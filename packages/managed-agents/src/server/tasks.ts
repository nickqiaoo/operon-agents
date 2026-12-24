import { createHash } from "node:crypto";
import { SUBAGENT_WAIT } from "operon-agents";
import type { PendingRunInterrupt, SubagentCompletion, SubagentExecutor, SubagentRequest, SubagentRoute, SubagentTicket } from "operon-agents";
import { childSessionId, doneId, spawnId } from "./internal-events.ts";
import type { SessionWork, WorkLease } from "./work.ts";

export interface ManagedTaskLimits {
  /** Total outstanding children, including queued and suspended calls. */
  readonly perRoot?: number;
  readonly perOwner?: number;
  readonly maxDepth?: number;
  readonly timeoutMs?: number;
}

export interface ManagedTask extends SubagentTicket {
  readonly rootId: string;
  readonly ownerKey: string;
  readonly parentId: string;
  readonly childId: string;
  readonly runId: string;
  readonly toolCallId: string;
  readonly route: readonly SubagentRoute[];
  readonly prompt: string;
  readonly title?: string;
  /** Saved active budget while the absolute deadline tracks the user wait. */
  readonly remainingMs?: number;
  readonly background: boolean;
  readonly createdAt: number;
  readonly deadline: number;
  readonly result?: SubagentCompletion;
  readonly sent: boolean;
  readonly cancelled?: boolean;
}

export interface ManagedTaskSummary extends SubagentTicket {
  readonly createdAt: number;
  readonly background: boolean;
  readonly title: string;
  readonly summary?: string;
  readonly status: "queued" | "running" | "waiting_user" | "completed" | "aborted" | "error";
}

export interface ManagedTaskStore {
  page(parent: string, limit: number, before?: { createdAt: number; taskId: string }, background?: "active" | "all"): Promise<readonly ManagedTaskSummary[]>;
  get(taskId: string): Promise<ManagedTask | undefined>;
  active(childId: string): Promise<ManagedTask | undefined>;
  previous(parentId: string, agentId: string): Promise<ManagedTask | undefined>;
  insert(task: ManagedTask, fence: number, limits: ManagedTaskLimits): Promise<void>;
  updateClock(task: ManagedTask, fence: number): Promise<void>;
  /** An input racing the last read keeps the task live under the next claim. */
  finish(task: ManagedTask, result: SubagentCompletion, fence: number, ifQuiet?: boolean): Promise<void>;
  sent(task: ManagedTask): Promise<void>;
  outbox(): Promise<readonly ManagedTask[]>;
  hasPendingResult(parentId: string): Promise<boolean>;
  expired(now: number): Promise<readonly string[]>;
  /** Defer only the observed operation. A late failure must not defer a new result or invocation. */
  deferDelivery(task: ManagedTask, until: number): Promise<void>;
  deferExpiry(childId: string, observedAt: number, until: number): Promise<void>;
  prepared(parentId: string): Promise<readonly ManagedTask[]>;
  cancelled(id: string): Promise<boolean>;
  cancel(parentId: string, id: string, fence?: number): Promise<void>;
  cancelRoot(rootId: string, fence: number): Promise<void>;
  childIds(parentId: string): Promise<readonly string[]>;
  purge(parentId: string): Promise<void>;
}

const WAIT_LIMIT = 7 * 24 * 60 * 60 * 1000;

/** The wait deadline is fixed across reopenings, partial answers and repeated questions. */
export function taskClock(task: ManagedTask, waiting: boolean, now: number): ManagedTask {
  if (waiting === (task.remainingMs !== undefined) || task.deadline <= now) return task;
  const limit = task.createdAt + WAIT_LIMIT;
  if (waiting) return { ...task, remainingMs: task.deadline - now, deadline: Math.max(task.deadline, limit) };
  return { ...task, remainingMs: undefined, deadline: Math.min(now + task.remainingMs!, task.deadline) };
}

export function waitId(item: PendingRunInterrupt): string | undefined {
  if (item.kind !== "input" || item.request.kind !== SUBAGENT_WAIT) return;
  const id = (item.request.display as { taskId?: unknown })?.taskId;
  if (typeof id === "string") return id;
}

function key(...parts: string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

export function taskTicket(task: ManagedTask): SubagentTicket {
  return { taskId: task.taskId, agentId: task.agentId, type: task.type };
}

/** Replayable outbox. Both destinations deduplicate by event id across worker restarts. */
export async function dispatch(work: SessionWork, task: ManagedTask): Promise<void> {
  if (task.sent) return;
  const { taskId, result } = task;
  if (!result) {
    await work.append(task.childId, [{ acceptedAt: task.createdAt, event: {
      id: spawnId(taskId), type: "user.message", processed_at: null,
      content: [{ type: "text", text: task.prompt }],
    } }]);
  } else {
    const common = { id: doneId(taskId), source: "subagent", event_id: taskId, processed_at: null };
    await work.append(task.parentId, [{ acceptedAt: Date.now(), event: task.background
      ? { ...common, type: "external.message", text: JSON.stringify(result) }
      : { ...common, type: "external.wake" } }], "existing");
  }
  await work.tasks!.sent(task);
}

export function executorFor(work: SessionWork, lease: WorkLease, ownerKey: string,
  current: ManagedTask | undefined, limits: ManagedTaskLimits): SubagentExecutor | false {
  const store = work.tasks;
  if (!store) return false;
  const parentId = lease.sessionId;
  const route = current?.route ?? [];
  return {
    route,
    async send(parent, to, message, mode, invocationId) {
      lease.assertCurrent();
      const task = await store.previous(parentId, to);
      if (!task?.background || task.ownerKey !== ownerKey || task.route.at(-1)?.parent !== parent
        || task.result || task.cancelled || !task.sent) return false;
      const id = spawnId(task.taskId) + "_" + key(invocationId);
      await work.append(task.childId, [{ acceptedAt: Date.now(), event: {
        id, type: "user.message", processed_at: null, mode, content: [{ type: "text", text: message }],
      } }], "existing");
      // A completed invocation cannot consume an amendment, even if resumed later.
      const current = await store.get(task.taskId);
      if (current && !current.result && !current.cancelled) return true;
      const processed = await work.processedInput(task.childId, id);
      return !!processed && "disposition" in processed.event && processed.event.disposition === "consumed";
    },
    list(activeOnly, limit) {
      return store.page(parentId, limit, undefined, activeOnly ? "active" : "all");
    },
    async cancel(taskId) {
      const task = await store.get(taskId);
      if (!task || task.parentId !== parentId || !task.background || task.result) return false;
      await store.cancel(parentId, taskId, lease.fence);
      await work.wake(task.childId);
      return true;
    },
    async submit(request: SubagentRequest) {
      if (request.background && current) throw new Error("A child session can only delegate foreground work");
      if (lease.signal.aborted) throw new Error("Session lease lost");
      if (route.length >= (limits.maxDepth ?? 6)) throw new Error("Subagent depth limit reached");
      const taskId = "task_" + key(parentId, request.runId, request.invocationId);
      const existing = await store.get(taskId);
      if (existing) return taskTicket(existing);
      const agentId = request.resume ?? request.name ?? "agent_" + taskId.slice(5, 21);
      const prior = await store.previous(parentId, agentId);
      if (request.resume && !prior) throw new Error("Unknown subagent " + agentId);
      if (prior && !request.resume) throw new Error("Agent name already in use: " + agentId);
      if (prior && (!prior.result || prior.ownerKey !== ownerKey || prior.route.at(-1)?.parent !== request.parent)) {
        throw new Error("Cannot resume this subagent here");
      }
      const type = prior?.type ?? request.type!;
      const createdAt = Date.now();
      const task: ManagedTask = {
        taskId, parentId, ownerKey, agentId, type, createdAt, rootId: current?.rootId ?? parentId,
        runId: request.runId, toolCallId: request.toolCallId, title: request.description, prompt: request.prompt, background: request.background,
        deadline: createdAt + (limits.timeoutMs ?? 1_800_000),
        childId: prior?.childId ?? childSessionId(key(parentId, agentId)),
        route: [...route, { parent: request.parent, type }], sent: false,
      };
      await store.insert(task, lease.fence, limits);
      // Foreground dispatch is committed by the worker after the interruption is durable.
      if (task.background) await dispatch(work, task);
      return taskTicket(task);
    },
  };
}

/** In-memory equivalent of ORDER BY time LIMIT 32. Never copy the backlog to sort it. */
export function duePage<T>(rows: Iterable<T>, now: number, due: (row: T) => number | undefined): T[] {
  const limit = 32;
  const page: { row: T; at: number }[] = [];
  for (const row of rows) {
    const at = due(row);
    if (at === undefined || at > now || (page.length === limit && at >= page.at(-1)!.at)) continue;
    let index = page.length;
    while (index && page[index - 1]!.at > at) index--;
    page.splice(index, 0, { row, at });
    if (page.length > limit) page.pop();
  }
  return page.map(item => item.row);
}

/** MemorySessionWork keeps the same fenced transitions as the SQL backends. */
export class MemoryTasks implements ManagedTaskStore {
  private readonly rows = new Map<string, ManagedTask & { repairAt?: number }>();
  private readonly check: (id: string, fence: number) => { woken: boolean };
  private readonly work: SessionWork;
  constructor(check: (id: string, fence: number) => { woken: boolean }, work: SessionWork) {
    this.check = check;
    this.work = work;
  }
  async page(parent: string, limit: number, before?: { createdAt: number; taskId: string }, background?: "active" | "all"): Promise<ManagedTaskSummary[]> {
    return [...this.rows.values()].filter(t => t.parentId === parent &&
      (!background || t.background && (background === "all" || !t.result)) && (!before ||
      t.createdAt < before.createdAt || t.createdAt === before.createdAt && t.taskId < before.taskId))
      .sort((a, b) => b.createdAt - a.createdAt || b.taskId.localeCompare(a.taskId)).slice(0, limit)
      .map(t => ({ ...taskTicket(t), background: t.background, createdAt: t.createdAt,
        title: t.title ?? t.agentId, summary: t.result?.output.slice(0, 500),
        status: t.result?.status ?? (t.remainingMs !== undefined ? "waiting_user" : t.sent ? "running" : "queued") }));
  }
  async get(id: string) { return this.rows.get(id); }
  async active(id: string) {
    for (const row of this.rows.values()) if (row.childId === id && !row.result) return row;
  }
  async previous(parent: string, name: string) {
    return [...this.rows.values()].findLast(t => t.parentId === parent && t.agentId === name);
  }
  async insert(t: ManagedTask, fence: number, limits: ManagedTaskLimits) {
    this.check(t.parentId, fence);
    if (this.rows.has(t.taskId)) return;
    const live = [...this.rows.values()].filter(r => !r.result);
    if (live.some(r => r.childId === t.childId)) throw new Error("Agent is busy");
    if (live.filter(r => r.rootId === t.rootId).length >= (limits.perRoot ?? 32) ||
        live.filter(r => r.ownerKey === t.ownerKey).length >= (limits.perOwner ?? 128)) throw new Error("Subagent quota reached");
    this.rows.set(t.taskId, t);
  }
  async updateClock(t: ManagedTask, fence: number) {
    this.check(t.childId, fence);
    const row = this.rows.get(t.taskId);
    if (row && !row.result && !row.cancelled) this.rows.set(t.taskId, { ...row, deadline: t.deadline, remainingMs: t.remainingMs });
  }
  async finish(t: ManagedTask, result: SubagentCompletion, fence: number, ifQuiet = false) {
    if (this.check(t.childId, fence).woken && ifQuiet) return;
    if (!this.rows.get(t.taskId)?.result) this.rows.set(t.taskId, { ...t, result, sent: false, repairAt: Date.now() });
  }
  async sent(t: ManagedTask) {
    const row = this.rows.get(t.taskId);
    if (row && !!row.result === !!t.result) this.rows.set(t.taskId, { ...row, sent: true });
  }
  async expired(now: number) {
    return duePage(this.rows.values(), now, t => t.result ? undefined : Math.max(t.deadline, t.repairAt ?? 0))
      .map(t => t.childId);
  }
  async hasPendingResult(parentId: string) {
    for (const task of this.rows.values()) {
      if (task.parentId !== parentId || !task.background) continue;
      if (!task.result) return true;
      // The parent's durable receipt can precede the sender's outbox ACK.
      if (!task.sent && !await this.work.processedInput(parentId, doneId(task.taskId))) return true;
    }
    return false;
  }
  async outbox() {
    const now = Date.now();
    return duePage(this.rows.values(), now, t =>
      !t.sent && (t.result || t.background && t.deadline > now) ? t.repairAt ?? t.createdAt : undefined);
  }
  async deferDelivery(task: ManagedTask, until: number) {
    const row = this.rows.get(task.taskId);
    if (!row || row.sent || !!task.result !== !!row.result) return;
    const repairAt = Math.max(row.repairAt ?? 0, row.result ? until : Math.min(row.deadline, until));
    this.rows.set(row.taskId, { ...row, repairAt });
  }
  async deferExpiry(childId: string, observedAt: number, until: number) {
    for (const row of this.rows.values()) {
      if (row.childId !== childId || row.result || row.deadline > observedAt) continue;
      this.rows.set(row.taskId, { ...row, repairAt: Math.max(row.repairAt ?? 0, until) });
      return;
    }
  }
  async prepared(parent: string) {
    return [...this.rows.values()].filter(t => t.parentId === parent && !t.sent && !t.background && !t.result);
  }
  async cancelled(id: string) { return this.rows.get(id)?.cancelled === true; }
  async cancel(parent: string, id: string, fence?: number) {
    if (fence !== undefined) this.check(parent, fence);
    const row = this.rows.get(id);
    if (row?.parentId === parent && !row.result) this.rows.set(id, { ...row, cancelled: true, deadline: 0, repairAt: 0 });
  }
  async cancelRoot(root: string, fence: number) {
    this.check(root, fence);
    for (const [id, task] of this.rows) {
      if (task.rootId === root && !task.result) this.rows.set(id, { ...task, cancelled: true, deadline: 0, repairAt: 0 });
    }
  }
  async childIds(parent: string) { return [...new Set((await this.children(parent)).map(t => t.childId))]; }
  async children(parent: string) { return [...this.rows.values()].filter(t => t.parentId === parent); }
  async purge(parent: string) { for (const [id, t] of this.rows) if (t.parentId === parent) this.rows.delete(id); }
}

