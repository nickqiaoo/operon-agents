/** Local scheduling belongs to the harness. A session exposes only its own commands and tools. */
import { SessionRepositoryNotFoundError } from "operon-agents-core";
import type { ExtensionAPI, ExtensionCommand, ExtensionDefinition, ExtensionHostContext, HarnessSessionHandle } from "../extensions/types.ts";
import { SYSTEM_CLOCKS } from "./clock.ts";
import { CronManager, type CronManagerOptions, type CronOperations } from "./manager.ts";
import { isValidCronTask, type CronPersistence } from "./persist.ts";
import { MAX_CRON_JOBS_PER_SESSION, cronCreateTool, cronDeleteTool, cronListTool } from "./tools.ts";
import { hasFireWithinYears, parseCronExpression } from "./cron-expr.ts";
import type { SessionCronTaskInit } from "./session-store.ts";
import type { CronTask } from "./types.ts";

const MAX_CRON_PROMPT_BYTES = 8 * 1024;
const STATE_KEY = "registry";
/** A session that cannot take its job is asked again after 1s, 2s, 4s … up to this. */
const MAX_RETRY_MS = 5 * 60_000;

/** The host-facing control surface (`session.extensionHandle<CronHandle>("cron")`) — what the
 *  old `session.createCronTask/…` facade became. */
export interface CronHandle {
  addTask(input: SessionCronTaskInit): CronTask;
  listTasks(): readonly CronTask[];
  removeTask(id: string): boolean;
  tick(): void;
  getNextFireTime(taskId?: string): number | null;
}

/** Host-path validation (the tools carry their own): trims/caps the input, refuses expressions
 *  that never fire within 5 years, enforces the per-session job cap. */
export function normalizeCronTaskInput(manager: CronOperations, input: SessionCronTaskInit): SessionCronTaskInit {
  const cron = input.cron.trim().split(/\s+/).join(" ");
  const prompt = input.prompt;
  if (cron.length === 0) throw new Error("Cron expression cannot be empty.");
  if (prompt.trim().length === 0) throw new Error("Cron prompt cannot be empty.");
  const promptBytes = Buffer.byteLength(prompt, "utf8");
  if (promptBytes > MAX_CRON_PROMPT_BYTES) {
    throw new Error(`Cron prompt exceeds ${MAX_CRON_PROMPT_BYTES} bytes (got ${promptBytes}).`);
  }
  if (manager.store.list().length >= MAX_CRON_JOBS_PER_SESSION) {
    throw new Error(`Cron job cap reached (max ${MAX_CRON_JOBS_PER_SESSION} per session).`);
  }
  const parsed = parseCronExpression(cron);
  if (!hasFireWithinYears(parsed, 5, manager.clocks.wallNow())) {
    throw new Error(`Cron expression ${JSON.stringify(cron)} has no fire within 5 years; refusing to schedule.`);
  }
  return { ...input, cron };
}

interface CronOptions extends CronManagerOptions {
  readonly persistence?: CronPersistence;
}

/** Only attached sessions have an API. Unloaded sessions cost one record per scheduled job. */
class CronService {
  private readonly manager: CronManager;
  private readonly attached = new Map<string, ExtensionAPI>();
  private readonly unsubscribe?: () => void;
  private readonly delivering = new Set<string>();
  /** Sessions that could not take a job last time. Loading one costs a full open, so a due job
   *  must not repeat it on every scheduler tick. */
  private readonly retries = new Map<string, { delay: number; at: number }>();
  private readonly now: () => number;
  private stopped = false;
  private release?: () => Promise<void>;
  private readonly confirmations = new Map<string, Promise<void>>();
  private readonly warn: ExtensionHostContext["warn"];
  private readonly confirming = new Map<string, { task: CronTask; target: HarnessSessionHandle }>();

  constructor(host: ExtensionHostContext, options: CronOptions) {
    this.warn = message => host.warn(message);
    this.now = (options.clocks ?? SYSTEM_CLOCKS).monoNowMs;
    const manager = this.manager = new CronManager(options);
    manager.attach({
      persistence: options.persistence,
      warn: host.warn,
      deliver: async (task, metadata, through) => {
        const id = task.sessionId;
        if (!id || this.stopped || this.delivering.has(id) || this.confirmations.has(id) ||
            this.now() < (this.retries.get(id)?.at ?? 0)) return false;
        this.delivering.add(id);
        try {
          // Look before loading: a session waiting on a person cannot take the job, and touching it
          // every second would also keep it from ever being unloaded.
          const found = await host.sessionState(id);
          if (found && found.state !== "idle") {
            if (!found.loaded) this.backOff(id);
            return false;
          }
          const target = await host.resumeSession(id);
          const api = this.attached.get(id);
          const status = target.status;
          if (!api || this.stopped || status?.state !== "idle" || status.gated || status.hasQueuedMessages ||
              manager.store.get(task.id) !== task) return false;
          if (!options.persistence) {
            const receipt = api.actions.steer(task.prompt, { metadata });
            if (!receipt) return false;
            this.retries.delete(id);
            await receipt.journaled;
            api.emitEvent("cron.fired", { ...metadata, prompt: task.prompt, buffered: receipt.wakeTurnId === null });
            return true;
          }
          const previous = task.pending ? await target.readSteer?.(task.pending.id, task.pending.through) : undefined;
          if (previous === "settled") {
            manager.confirm(task);
            return false;
          }
          const reserved = await manager.reserve(task, through);
          const pending = reserved?.pending;
          this.retries.delete(id);
          // Saving the registry yielded. Do not enqueue into a replaced, busy or closing session.
          const current = target.status;
          if (!reserved || !pending || this.stopped || this.attached.get(id) !== api ||
              current?.state !== "idle" || current.gated || current.hasQueuedMessages) return false;
          this.confirming.set(id, { task: reserved, target });
          const receipt = previous && target.requeue
            ? target.requeue(previous)
            : target.steerTo("main", task.prompt, { kind: "extension", extensionId: "cron", channel: "steering", metadata }, { id: pending.id });
          await receipt.journaled;
          api.emitEvent("cron.fired", { ...metadata, prompt: task.prompt, buffered: receipt.wakeTurnId === null });
          // The enqueue itself is recoverable but not final. Consumption confirms it below.
          return false;
        } catch (error) {
          if (error instanceof SessionRepositoryNotFoundError) await this.remove(id);
          else host.warn(`Delivery to ${id} failed, next attempt in ${Math.round(this.backOff(id) / 1000)}s: ${error}`);
          return false;
        } finally {
          this.delivering.delete(id);
        }
      },
    });
    this.unsubscribe = host.onSessionDeleted?.(id => this.remove(id));
  }

  async start(persistence?: CronPersistence): Promise<void> {
    this.release = await persistence?.acquire?.();
    await this.manager.loadPersisted();
    this.manager.start();
  }

  /** An explicit request: whatever is waiting out a retry is tried now. */
  tick(): void {
    for (const retry of this.retries.values()) retry.at = 0;
    this.manager.tick();
  }

  private backOff(id: string): number {
    const previous = this.retries.get(id)?.delay;
    const delay = Math.min(MAX_RETRY_MS, previous === undefined ? 1_000 : previous * 2);
    this.retries.set(id, { delay, at: this.now() + delay });
    return delay;
  }

  async migrate(api: ExtensionAPI, fork: boolean): Promise<void> {
    const previous = await api.state.get<unknown>(STATE_KEY);
    if (!Array.isArray(previous)) return;
    // A fork may contain a copy of an old session registry. Only its source owns those jobs.
    if (!fork) await this.manager.importTasks(api.sessionId, previous.filter(isValidCronTask));
    await api.state.delete(STATE_KEY);
  }

  attach(api: ExtensionAPI) {
    if (this.stopped) return;
    const id = api.sessionId;
    this.attached.set(id, api);
    // It is loaded now, so asking is cheap again. The delay itself stays until a job gets through:
    // an open that fails after this point must keep backing off.
    const retry = this.retries.get(id);
    if (retry) retry.at = 0;
    api.onEvent(event => {
      const entry = this.confirming.get(id);
      const pending = entry?.task.pending;
      if (!entry || !pending) return;
      const matches = event.type === "steer.discarded" ? event.steerId === pending.id :
        event.type === "message.appended" && event.origin?.kind === "extension" && event.origin.steerId === pending.id;
      if (!matches) return;
      this.confirming.delete(id);
      // In optimistic publication mode the event can precede its write. Only acknowledge
      // the durable record. A failed read leaves the reservation available for the next tick.
      const read = entry.target.readSteer?.(pending.id, pending.through);
      if (!read) return;
      const confirmation = read.then(state => {
        if (state === "settled") this.manager.confirm(entry.task);
      }).catch(error => this.warn(`Could not confirm delivery to ${id}: ${error}`))
        .finally(() => this.confirmations.delete(id));
      this.confirmations.set(id, confirmation);
    });
    const view = this.manager.forSession(id);
    const live = () => {
      if (this.attached.get(id) !== api) throw new Error("Cron extension is detached");
      return view;
    };
    const manager: CronOperations = {
      ...view,
      addTask: input => live().addTask(input),
      removeTasks: ids => live().removeTasks(ids),
    };
    return { manager, detach: () => this.detach(api) };
  }

  async detach(api: ExtensionAPI): Promise<void> {
    if (this.attached.get(api.sessionId) === api) {
      this.attached.delete(api.sessionId);
      this.confirming.delete(api.sessionId);
    }
    await this.confirmations.get(api.sessionId);
    await this.manager.flushPersist();
  }

  private async remove(id: string): Promise<void> {
    this.retries.delete(id);
    const view = this.manager.forSession(id);
    view.removeTasks(view.store.list().map(task => task.id));
    await view.flushPersist();
  }

  async close(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.unsubscribe?.();
    this.attached.clear();
    this.confirming.clear();
    await Promise.allSettled(this.confirmations.values());
    try { await this.manager.stop(); }
    finally { await this.release?.(); }
  }
}

export function cronExtension(options: CronOptions = {}): ExtensionDefinition<CronService> {
  return {
    id: "cron",
    async harness(host) {
      const service = new CronService(host, options);
      try {
        await service.start(options.persistence);
      } catch (error) {
        // Keep the original registry intact. Ordinary sessions can still open without cron.
        await service.close();
        host.warn(`Cron disabled because the registry could not be loaded: ${error}`);
      }
      return service;
    },
    async session(api, { shared }) {
      const attachment = await shared.attach(api);
      if (!attachment) return;
      const { manager, detach } = attachment;
      if (options.persistence) api.on("session.start", ({ reason }) => shared.migrate(api, reason === "fork"));
      api.registerTool(cronCreateTool(manager));
      api.registerTool(cronDeleteTool(manager));
      api.registerTool(cronListTool(manager));
      const handle: CronHandle = {
        addTask: input => manager.addTask(normalizeCronTaskInput(manager, input)),
        listTasks: () => manager.store.list(),
        removeTask: id => manager.removeTasks([id]).length > 0,
        tick: () => shared.tick(),
        getNextFireTime: id => {
          if (id !== undefined) return manager.getNextFireForTask(id);
          const times = manager.store.list().map(task => manager.getNextFireForTask(task.id)).filter(t => t !== null);
          return times.length ? Math.min(...times) : null;
        },
      };
      api.expose(handle);
      api.registerCommand(cronCommand(handle));
      return detach;
    },
  };
}

/** `/cron` — behaviorally the command the core registry used to carry, now carried by the
 *  extension itself: attached ⇒ the command exists, detached ⇒ it doesn't. */
function cronCommand(handle: CronHandle): ExtensionCommand {
  return {
    name: "cron",
    description: "Manage cron jobs (list | add <m h dom mon dow> <prompt> [--once] | remove <id> | tick | next [id]).",
    run: (rawArgs) => {
      const { head: sub, tail } = splitHead(rawArgs);
      if (sub.length === 0 || sub === "list") {
        const tasks = handle.listTasks();
        return { ok: true, message: `${tasks.length} cron job(s).`, data: tasks };
      }
      if (sub === "add") {
        const init = parseCronAdd(tail);
        if (init === undefined) return { ok: false, message: "Usage: /cron add <m h dom mon dow> <prompt> [--once]" };
        try {
          const task = handle.addTask(init);
          return { ok: true, message: `Scheduled cron job ${task.id} (${task.cron}).`, data: task };
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) };
        }
      }
      if (sub === "remove" || sub === "delete" || sub === "rm") {
        const { head: id } = splitHead(tail);
        if (id.length === 0) return { ok: false, message: `Usage: /cron ${sub} <id>` };
        return handle.removeTask(id)
          ? { ok: true, message: `Removed cron job ${id}.` }
          : { ok: false, message: `No cron job "${id}".` };
      }
      if (sub === "tick") {
        handle.tick();
        return { ok: true, message: "Cron ticked.", data: { nextFireAt: handle.getNextFireTime() } };
      }
      if (sub === "next") {
        const { head: id } = splitHead(tail);
        const taskId = id.length > 0 ? id : undefined;
        const nextFireAt = handle.getNextFireTime(taskId);
        return {
          ok: true,
          message: nextFireAt === null ? "No upcoming cron fire." : `Next fire at ${nextFireAt}.`,
          data: { taskId: taskId ?? null, nextFireAt },
        };
      }
      return { ok: false, message: `Unknown /cron action: ${sub}` };
    },
  };
}

function splitHead(input: string): { head: string; tail: string } {
  const trimmed = input.trim();
  const space = trimmed.search(/\s/);
  return space === -1 ? { head: trimmed, tail: "" } : { head: trimmed.slice(0, space), tail: trimmed.slice(space + 1).trim() };
}

function parseCronAdd(input: string): { cron: string; prompt: string; recurring: boolean } | undefined {
  let recurring = true;
  const tokens: string[] = [];
  for (const token of input.trim().split(/\s+/)) {
    if (token.length === 0) continue;
    if (token === "--once") recurring = false;
    else tokens.push(token);
  }
  if (tokens.length < 6) return undefined; // 5 cron fields + at least one prompt token
  return { cron: tokens.slice(0, 5).join(" "), prompt: tokens.slice(5).join(" "), recurring };
}
