import { OutputBudget } from "../../tool/execution/tool-output.ts";
import { outputEnvironmentId } from "../../tool/task-log.ts";
import type { Environment } from '../../tool/environment.ts';
import { taskToSubagentRecord, taskToWorkflowSnapshot } from "./projections.ts";
import type { SubagentExecutor } from "../../agent/subagent-executor.ts";
import type { SubagentRecord } from "../../agent/subagent.ts";
import type { WorkflowSnapshot } from "../../agent/workflow/snapshot.ts";
import { randomBytes } from "node:crypto";

import { errorMessage } from "../../conversation/errors.ts";
import type { AgentEvent, EventSink } from "../../events/index.ts";
import type { SteerBus } from "../../conversation/steer.ts";
import type { SessionContext } from "../capability.ts";
import type { SessionStore } from "../../store/index.ts";
import { conversationOutput, fileOutput, observable, recordOutput, snapshotOutput } from "./output-source.ts";
import { STALL_THRESHOLD_MS, startStallWatchdog } from "./stall-watchdog.ts";
import type { StallWatchdogTiming } from "./stall-watchdog.ts";
import type { BackgroundSpawner, CommandStarter, DetachOffer, DetachResult, LocalTaskHost, MonitorSpawnOptions, ProcessSpawnOptions, QuestionSpawnOptions, TaskAdoption } from "../../tool/background.ts";
import type { ToolResult } from "../../tool/types.ts";
import { CommandBackgroundTask, COMMAND_NOT_STOPPED_REASON } from "../../tool/command-task.ts";
import { isMonitorInfo, MonitorBackgroundTask, monitorTerminalHead } from "./monitor-task.ts";
import { QuestionBackgroundTask } from "./question-task.ts";
import { isPersistedTaskTerminal } from "./persist.ts";
import type { BackgroundTaskPersistence, PersistedTask } from "./persist.ts";
import { TERMINAL_STATUSES, isBackgroundTaskTerminal, taskOutputRef } from "../../tool/background-task.ts";
import type {
  BackgroundTask,
  BackgroundTaskInfo,
  BackgroundTaskInfoBase,
  BackgroundTaskOutputDelta,
  BackgroundTaskOutputSnapshot,
  BackgroundTaskSettlement,
  BackgroundTaskStatus,
  TaskOutputLocation,
  TaskOutputSource,
} from "../../tool/background-task.ts";

/** The file variant, named so the read helpers can take it without re-narrowing. */
type TaskFileLocation = Extract<TaskOutputLocation, { kind: "file" }>;

const SIGTERM_GRACE_MS = 5_000;

const _ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

function generateTaskId(kind: string): string {
  const bytes = randomBytes(8);
  let suffix = "";
  for (let i = 0; i < 8; i++) suffix += _ALPHABET[bytes[i]! % 36];
  return `${kind}-${suffix}`;
}

/** Remove task-store bookkeeping before a persisted ghost crosses the public manager API. */
function publicTaskInfo(task: PersistedTask): BackgroundTaskInfo {
  const {
    schemaVersion: _schemaVersion,
    revision: _revision,
    notificationQueuedAt: _notificationQueuedAt,
    notifiedAt: _notifiedAt,
    ...info
  } = task;
  return info as BackgroundTaskInfo;
}

export type { BackgroundTaskOutputDelta, BackgroundTaskOutputSnapshot } from "../../tool/background-task.ts";

export interface BackgroundManagerOptions {
  /** Track resumable remote jobs while keeping in-process executors unavailable. */
  readonly remoteOnly?: boolean;
  readonly cancelRemote?: (taskId: string) => Promise<boolean>;
  readonly listRemote?: SubagentExecutor["list"];
  readonly maxRunningTasks?: number;
  /** Shared cap for unflushed text from all local tool executions. Defaults to 8 MiB. */
  readonly maxBufferedOutputBytes?: number;
  readonly now?: () => number;
  /** Timing of the stuck-on-a-prompt check for command tasks (see stall-watchdog.ts). */
  readonly stallDetection?: StallWatchdogTiming;
  /** How long a finishing subagent waits for commands it left running. Defaults to 10 minutes. */
  readonly commandWaitMs?: number;
}

/** As long as a foreground command may take: past that it is likelier a server than a job. */
const COMMAND_WAIT_MS = 10 * 60_000;
/** Longest delay a timer accepts; the subagent's own deadline ends the wait well before it. */
const MAX_WAIT_MS = 2 ** 31 - 1;

export interface BackgroundManagerRuntime {
  readonly environment?: Environment;
  /**
   * Every environment of the session (root included). A process task recorded on one of them
   * — matched by sandbox id — is reconciled and stopped THERE after a restart. Absent = the
   * root environment only.
   */
  readonly environments?: readonly Environment[];
  /** The main conversation's inbox, and the only one without `inboxFor`. */
  readonly steer?: SteerBus;
  /** The inbox of the frame a task was started from (`SessionContext.inboxFor`). */
  readonly inboxFor?: SessionContext["inboxFor"];
  readonly events?: EventSink;
  readonly sessionId?: string;
  readonly address?: string;
  /** Durable per-task status store. Absent → the manager runs purely in memory (no reconcile
   *  across process restarts), matching a session with no durable store. */
  readonly persistence?: BackgroundTaskPersistence;
  /** The session's append log, for reading shard-backed output (a sub-agent's conversation).
   *  Absent → shard locations cannot be served and say so, which is the honest answer for a
   *  storeless session: nothing was persisted to read back. */
  readonly store?: SessionStore;
}

interface ManagedTask {
  readonly taskId: string;
  readonly task: BackgroundTask;
  status: BackgroundTaskStatus;
  readonly startedAt: number;
  endedAt: number | null;
  readonly waiters: Array<() => void>;
  terminalFired: boolean;
  stopReason?: string | undefined;
  terminalNotificationSuppressed?: boolean | undefined;
  /** Settle-notification ledger; see `PersistedTask.notificationQueuedAt`. */
  notificationQueuedAt?: number | undefined;
  notifiedAt?: number | undefined;
  revision: number;
  /** Last write the store confirmed. Failed writes must keep running work resident. */
  persistedRevision?: number;
  readonly abortController: AbortController;
  readonly outputStatus?: TaskAdoption["outputStatus"];
  readonly outputRef?: BackgroundTaskInfo["outputRef"];
  lifecyclePromise: Promise<void>;
  /** Stops the stuck-on-a-prompt watch; set while a command task is running in the background. */
  stopStallWatch?: (() => void) | undefined;
}

export interface BackgroundTaskDefinition {
  readonly kind: BackgroundTaskInfo["kind"];
  restore?(record: PersistedTask): Promise<BackgroundTask | "lost" | "parked" | "handled">;
  readOutput?(record: BackgroundTaskInfo): Promise<string | undefined>;
}

export class BackgroundManager implements BackgroundSpawner {
  private readonly definitions = new Map<BackgroundTaskInfo["kind"], BackgroundTaskDefinition>();

  /** @internal Installed by the capability owning this kind of work. */
  define(definition: BackgroundTaskDefinition): () => void {
    this.definitions.set(definition.kind, definition);
    return () => {
      if (this.definitions.get(definition.kind) === definition) this.definitions.delete(definition.kind);
    };
  }

  async restoreKind(kind: BackgroundTaskInfo["kind"]): Promise<void> {
    for (const task of [...this.ghosts.values()]) {
      if (task.kind === kind && !isPersistedTaskTerminal(task.status)) await this.restoreTask(task);
    }
  }

  private readonly restoring = new Map<string, Promise<boolean>>();
  private restoreTask(record: PersistedTask): Promise<boolean> {
    const id = record.taskId;
    const existing = this.restoring.get(id);
    if (existing) return existing;
    const pending = (async () => {
      const result = await this.definitions.get(record.kind)?.restore?.(record);
      if (result === undefined || result === "lost") return false;
      if (typeof result !== "string" && !this.tasks.has(id)) {
        this.registerTask(result, record);
        this.ghosts.delete(id);
      }
      return true;
    })().finally(() => this.restoring.delete(id));
    this.restoring.set(id, pending);
    return pending;
  }

  private readonly tasks = new Map<string, ManagedTask>();
  private readonly offers = new Map<string, Map<string, DetachOffer>>();
  private reservations = 0;
  readonly outputBudget: OutputBudget;
  // Tasks loaded from the persistence store on reopen with no live process driving them.
  // `reconcile` reclassifies the non-terminal ones as `lost`. Terminal ghosts stay as a
  // read-through record for `/tasks` (list activeOnly=false) and `getTask`.
  private readonly ghosts = new Map<string, PersistedTask>();
  // Settles this process has already resent. The durable ledger cannot carry this: its entry
  // only closes when the recipient CONSUMES the message, so between the resend and that
  // confirmation the record still reads "owed" — and `reconcile` is a public call a host may
  // make more than once. Process-local by design: a real restart starts empty and resends.
  private readonly redelivered = new Set<string>();
  private readonly maxRunningTasks?: number;
  private readonly now: () => number;

  private steer?: SteerBus;
  private inboxes?: SessionContext["inboxFor"];
  private events?: EventSink;
  private sessionId = "";
  private address = "main";
  private persistence?: BackgroundTaskPersistence;
  private store?: SessionStore;
  private unsubscribeConsumption?: () => void;
  /** Serialize the whole task store, including the KV backend's shared task index. */
  private persistenceChain: Promise<void> = Promise.resolve();
  private readonly stallDetection: StallWatchdogTiming;
  private readonly commandWaitMs: number;

  readonly remoteOnly: boolean;
  readonly cancelRemote?: BackgroundManagerOptions["cancelRemote"];
  readonly listRemote?: BackgroundManagerOptions["listRemote"];

  constructor(options: BackgroundManagerOptions = {}) {
    this.remoteOnly = options.remoteOnly ?? false;
    this.outputBudget = new OutputBudget(options.maxBufferedOutputBytes);
    this.cancelRemote = options.cancelRemote;
    this.listRemote = options.listRemote;
    this.define({ kind: "process", restore: async record => await this.restoreCommand(record) ? "handled" : "lost" });
    this.maxRunningTasks = options.maxRunningTasks;
    this.now = options.now ?? Date.now;
    this.stallDetection = options.stallDetection ?? {};
    this.commandWaitMs = options.commandWaitMs ?? COMMAND_WAIT_MS;
  }

  private environment?: Environment;
  private environments: readonly Environment[] = [];

  attach(runtime: BackgroundManagerRuntime): void {
    this.environment = runtime.environment;
    this.environments = runtime.environments ?? [];
    this.steer = runtime.steer;
    this.inboxes = runtime.inboxFor;
    this.events = runtime.events;
    this.sessionId = runtime.sessionId ?? "";
    this.address = runtime.address ?? "main";
    // These are session identity, so an explicit storeless attach must clear a prior session's
    // handles instead of accidentally reading/writing the old session.
    this.persistence = runtime.persistence;
    this.store = runtime.store;
    // Close the settle-notification ledger from the only evidence that counts: the message
    // reaching the recipient's conversation. `steer` alone only reaches an in-memory queue.
    this.unsubscribeConsumption?.();
    this.unsubscribeConsumption = runtime.events?.subscribe((event: AgentEvent) => {
      if (event.type !== "message.appended") return;
      const origin = event.origin;
      if (origin?.kind !== "background_task") return;
      this.stampNotified(origin.taskId);
    });
  }

  /** Undo `attach`'s subscription. (Not `detach` — that one moves a tool call to the
   *  background and is part of the spawner surface.) */
  detachRuntime(): void {
    this.unsubscribeConsumption?.();
    this.unsubscribeConsumption = undefined;
  }

  /**
   * Load persisted task records for this session (called on reopen, before `reconcile`).
   * Records whose id is already a live task in this process are skipped — live always wins.
   */
  async loadFromDisk(): Promise<void> {
    // `attach` may move a manager to another session. A storeless target must see an empty
    // durable registry, not the prior session's already-loaded ghosts.
    this.ghosts.clear();
    if (this.persistence === undefined) return;
    const records = this.remoteOnly && this.persistence.listPending
      ? await this.persistence.listPending() : await this.persistence.listTasks();
    for (const task of records) {
      if (this.tasks.has(task.taskId)) continue;
      this.ghosts.set(task.taskId, task);
    }
  }

  /**
   * Reclassify orphaned tasks — a non-terminal ghost means the process that spawned it exited
   * without writing a terminal status, so it is dead → `lost`. Writes the terminal status back
   * (idempotent: `lost` is itself terminal, so a later reopen skips it) and emits a terminated
   * event. Call after `loadFromDisk` on session reopen. Returns the reclassified records.
   */
  async reconcile(): Promise<readonly BackgroundTaskInfo[]> {
    const lost: BackgroundTaskInfo[] = [];
    for (const [id, task] of this.ghosts) {
      if (!isPersistedTaskTerminal(task.status)) {
        if (await this.restoreTask(task)) continue;
        const updated: PersistedTask = {
          ...task,
          status: "lost",
          endedAt: task.endedAt ?? this.now(),
          revision: task.revision + 1,
        };
        this.ghosts.set(id, updated);
        await this.enqueuePersist(updated);
        const info = publicTaskInfo(updated);
        this.emitTerminated(info);
        this.steerLost(info);
        lost.push(info);
        continue;
      }
      // Terminal, so the work itself finished — but if its notification was queued and never
      // confirmed, the process died before the model ever saw the result. Resend it. (Neither
      // stamp ⇒ nothing was ever owed: a suppressed settle. Leave it alone.)
      if (task.notificationQueuedAt !== undefined && task.notifiedAt === undefined && !this.redelivered.has(id)) {
        this.redelivered.add(id);
        this.steerUnconfirmed(task);
      }
    }
    return lost;
  }

  spawnCommand(start: CommandStarter, command: string, description: string, options?: ProcessSpawnOptions): string {
    return this.registerTask(new CommandBackgroundTask(start, command, description, options));
  }

  spawnMonitor(start: CommandStarter, command: string, description: string, options: MonitorSpawnOptions): string {
    return this.registerTask(new MonitorBackgroundTask(start, command, description, options));
  }

  spawnQuestion(
    run: (signal: AbortSignal) => Promise<ToolResult>,
    description: string,
    options: QuestionSpawnOptions,
  ): { readonly taskId: string; readonly status: string } {
    const taskId = this.registerTask(new QuestionBackgroundTask(run, description, options));
    return { taskId, status: this.getTask(taskId)?.status ?? "running" };
  }

  // ── Attach / detach (foreground ↔ background) ─────────────────────────────────

  get outputStore(): SessionStore | undefined { return this.store; }

  get localTaskHost(): LocalTaskHost | undefined { return this.remoteOnly ? undefined : this; }

  offerDetach(id: string, executionId: string, offer: DetachOffer): () => void {
    const calls = this.offers.get(id) ?? new Map<string, DetachOffer>();
    calls.set(executionId, offer);
    this.offers.set(id, calls);
    return () => {
      if (calls.delete(executionId) && !calls.size) this.offers.delete(id);
    };
  }

  /** Capacity is reserved before any asynchronous log preparation. No task is
   * visible to listeners until the same controller and output have an owner. */
  reserveTask(): ReturnType<LocalTaskHost["reserveTask"]> {
    if (this.remoteOnly || !this.hasCapacity()) return undefined;
    this.reservations++;
    let active = true;
    const release = () => {
      if (active) this.reservations--;
      active = false;
    };
    return {
      release,
      install: (task, adoption) => {
        if (!active) throw new Error("Expired task reservation");
        release();
        return this.install(task, undefined, adoption);
      },
    };
  }

  /** The execution id prevents an old UI action affecting a later call with a reused id. */
  async requestDetach(toolCallId: string, executionId: string): Promise<DetachResult> {
    const offer = this.offers.get(toolCallId)?.get(executionId);
    if (!offer) return { moved: false, reason: "unavailable" };
    try { return await offer.request(); }
    catch { return { moved: false, reason: "failed" }; }
  }

  registerTask(task: BackgroundTask, restored?: PersistedTask): string {
    return this.install(task, restored);
  }

  private install(
    task: BackgroundTask,
    restored?: PersistedTask,
    adoption?: TaskAdoption,
  ): string {
    if (this.remoteOnly && task.kind !== "mcp") throw new Error("Local background execution is disabled");
    this.assertDurableOutput(task);
    if (!restored) this.assertCanRegister();
    const taskId = restored?.taskId ?? generateTaskId(task.idPrefix);
    task.onRegistered?.(taskId);
    const entry: ManagedTask = {
      taskId,
      task,
      status: "running",
      startedAt: restored?.startedAt ?? this.now(),
      endedAt: null,
      waiters: [],
      terminalFired: false,
      revision: restored?.revision ?? 0,
      abortController: adoption?.owner ?? new AbortController(),
      outputStatus: adoption?.outputStatus,
      outputRef: restored?.outputRef ?? taskOutputRef(task.outputLocation),
      lifecyclePromise: Promise.resolve(),
    };
    this.tasks.set(taskId, entry);

    adoption?.commit(taskId);

    // Persist the origin + stable task id BEFORE starting user work. If the process dies after
    // start but before the spawn ack reaches conversation history, cold recovery can still map
    // `(parentAddress, toolCallId)` back to this task. A failed persistence backend is already
    // fail-soft inside persistLive; storeless sessions simply continue in memory.
    const persisted = this.persistLive(entry);
    entry.lifecyclePromise = persisted
      .then(() =>
        task.start({
          signal: entry.abortController.signal,
          update: () => this.persistLive(entry),
          settle: (settlement) => this.settleTask(entry, settlement),
          notify: (text, options) => this.steerTaskNotice(entry, text, options),
        }),
      )
      .catch(async (error: unknown) => {
        const aborted = entry.abortController.signal.aborted;
        await this.settleTask(entry, {
          status: aborted ? "killed" : "failed",
          stopReason: aborted ? undefined : errorMessage(error),
        });
      });

    this.emitStarted(this.toInfo(entry));
    this.watchForStall(entry);
    return taskId;
  }

  /**
   * Background commands only: a foreground one has a timeout and a watching user, and other
   * kinds have no terminal prompt to get stuck on. Started once the task is in the background —
   * a detached run starts watching at the moment it detaches.
   */
  private watchForStall(entry: ManagedTask): void {
    const location = entry.task.outputLocation;
    if (entry.task.kind !== "process" || location?.kind !== "file" || TERMINAL_STATUSES.has(entry.status)) return;
    // A monitor's stdout is an event stream: a quiet one is waiting for its event, not for input.
    if (entry.task instanceof MonitorBackgroundTask) return;
    entry.stopStallWatch = startStallWatchdog(location, (tail) => this.steerStalled(entry, tail), this.stallDetection);
  }

  /** The inbox a task's news goes to, and whether that is still the frame that started it. */
  private inboxOf(task: { readonly parentAddress?: string | undefined }): { readonly steer: SteerBus; readonly adoptedFrom?: string } | undefined {
    const owner = task.parentAddress;
    const inbox = owner === undefined ? undefined : this.inboxes?.(owner);
    if (inbox === undefined) return this.steer === undefined ? undefined : { steer: this.steer };
    // Only a subagent's address has a parent segment; a root frame's is flat, handoff or not.
    return inbox.address === owner || !owner!.includes("/")
      ? { steer: inbox.steer }
      : { steer: inbox.steer, adoptedFrom: owner!.slice(owner!.lastIndexOf("/") + 1) };
  }

  /** File a settle notice. A frame that did not start the task is told who did. */
  private steerSettled(info: BackgroundTaskInfo, summary: string): void {
    const inbox = this.inboxOf(info);
    if (inbox === undefined) return;
    const text = inbox.adoptedFrom === undefined ? summary : `${summary}\n(Started by subagent ${inbox.adoptedFrom}, which has already finished.)`;
    // The rendered tag is the durable settle record (journaled next turn); the identity
    // attrs are what the subagent/workflow folds match on.
    inbox.steer.steer(text, {
      kind: "background_done",
      taskId: info.taskId,
      summary: text,
      ...(info.toolCallId !== undefined ? { toolCallId: info.toolCallId } : {}),
      ...settleIdentity(info),
    });
    this.stampNotificationQueued(info.taskId);
  }

  /**
   * Hold a subagent that is about to finish while work it started is still running.
   *
   * A main conversation can stop and be woken by the notice; a subagent that stops is gone, and
   * its last words ("waiting for the tests") become its answer. So wait for the notice here, and
   * answer whether the frame has something new to read.
   *
   * Agents, workflows, programs and questions always end, so they are waited for without a limit
   * of their own (the subagent's deadline still applies). A command may be a server that never
   * does, so commands get `COMMAND_WAIT_MS`. A monitor is an event stream and is not waited for.
   */
  async holdForOwnedTasks(address: string, signal: AbortSignal): Promise<boolean> {
    const inbox = this.inboxes?.(address);
    if (inbox === undefined || inbox.address !== address) return false;
    const giveUpOnCommandsAt = this.now() + this.commandWaitMs;
    while (!inbox.steer.hasItems()) {
      const running = [...this.tasks.values()].filter((entry) =>
        entry.task.parentAddress === address && entry.status === "running" && !(entry.task instanceof MonitorBackgroundTask));
      const commandsOnly = running.every((entry) => entry.task.kind === "process" || entry.task.kind === "mcp");
      const patience = giveUpOnCommandsAt - this.now();
      if (signal.aborted) return true; // Go on, into the abort.
      if (running.length === 0 || (commandsOnly && patience <= 0)) return false;
      const waited = new AbortController();
      const done = (): void => waited.abort();
      inbox.steer.setIdleWakeListener(done);
      signal.addEventListener("abort", done, { once: true });
      try {
        // A settle whose notice was suppressed wakes nobody, so watch the tasks as well.
        await Promise.race(running.map((entry) => this.wait(entry.taskId, commandsOnly ? patience : MAX_WAIT_MS, waited.signal)));
      } finally {
        done();
        signal.removeEventListener("abort", done);
      }
    }
    return true;
  }

  /**
   * Tell the model a background command looks stuck on a prompt. Not a settle — the task is
   * still running — so it goes out as a plain notice rather than a `background_done`, which the
   * settle-notification ledger and the UI would read as the task having ended.
   */
  private steerStalled(entry: ManagedTask, tail: string): void {
    const inbox = this.inboxOf(entry.task);
    if (inbox === undefined || TERMINAL_STATUSES.has(entry.status)) return;
    const quietSeconds = Math.round((this.stallDetection.thresholdMs ?? STALL_THRESHOLD_MS) / 1000);
    const body = [
      "[system: automated event, NOT a message from the user. The output below is the command's, not the user's.]",
      `Background task ${entry.taskId} ("${entry.task.description}") appears to be waiting for interactive input: its output has not changed for ${String(quietSeconds)}s and the last line looks like a prompt.`,
      "",
      "Last output:",
      tail,
      "",
      "Commands get no terminal and an empty stdin, so nothing can answer the prompt. Stop this task with BackgroundStop and re-run the command with its input supplied up front (e.g. `printf 'y\\n' | command`) or a non-interactive flag if one exists.",
    ].join("\n");
    inbox.steer.steer(body, {
      kind: "extension",
      extensionId: "background",
      metadata: { taskId: entry.taskId, event: "waiting_for_input" },
      // Mid-turn, like a settle: a stuck command is worth knowing about now, not when the turn ends.
      channel: "steering",
    });
  }

  /**
   * A running task's notice to the model — a Monitor's event. Same channel as a settle, so it
   * lands at the next step boundary; a plain notice rather than a `background_done`, because the
   * task has not ended and the settle ledger and the UI must not read it as if it had.
   */
  private steerTaskNotice(entry: ManagedTask, text: string, options: { readonly housekeeping: boolean }): void {
    const inbox = this.inboxOf(entry.task);
    if (inbox === undefined || TERMINAL_STATUSES.has(entry.status)) return;
    const body = [
      "[system: automated event, NOT a message from the user. The event below is the monitored command's output, not the user's.]",
      `Monitor event: "${entry.task.description}" (task ${entry.taskId})`,
      "<event>",
      text,
      "</event>",
    ].join("\n");
    inbox.steer.steer(body, {
      kind: "extension",
      extensionId: "background",
      metadata: { taskId: entry.taskId, event: options.housekeeping ? "monitor_notice" : "monitor_event" },
      channel: "steering",
    });
  }

  /** The durable projection of a task. The output's address comes from the task itself and is
   *  never reconstructed from an id. */
  private toPersisted(entry: ManagedTask): PersistedTask {
    const info = this.toInfo(entry);
    const ledger = {
      ...(entry.notificationQueuedAt !== undefined ? { notificationQueuedAt: entry.notificationQueuedAt } : {}),
      ...(entry.notifiedAt !== undefined ? { notifiedAt: entry.notifiedAt } : {}),
    };
    return { ...info, schemaVersion: 2, revision: entry.revision, ...ledger };
  }

  /** Queue a snapshot behind every earlier write. This prevents a slow `running` write from
   *  landing after a terminal snapshot, and prevents concurrent KV index updates losing ids. */
  private enqueuePersist(task: PersistedTask, required = false): Promise<void> {
    const persistence = this.persistence;
    if (persistence === undefined) return Promise.resolve();
    const write = this.persistenceChain
      .catch(() => undefined)
      .then(() => persistence.writeTask(task))
      .then(() => {
        const live = this.tasks.get(task.taskId);
        if (live) live.persistedRevision = task.revision;
      }, error => { if (required) throw error; });
    this.persistenceChain = required ? write.catch(() => {}) : write;
    return write;
  }

  /** Drain snapshots accepted before an owning capability releases the session. */
  async flush(): Promise<void> { await this.persistenceChain; }

  /** Capture the next monotonic revision before placing it on the persistence queue. */
  private async persistLive(entry: ManagedTask): Promise<void> {
    if (this.persistence === undefined) return;
    entry.revision += 1;
    await this.enqueuePersist(this.toPersisted(entry));
  }

  /** An already-started tool can keep running in the foreground if the registry is full. */
  hasCapacity(): boolean {
    return this.maxRunningTasks === undefined || this.activeTaskCount() + this.reservations < this.maxRunningTasks;
  }

  private assertCanRegister(): void {
    if (this.hasCapacity()) return;
    throw new Error("Too many background tasks are already running.");
  }

  /** Background status is metadata, never a result store. Every non-question task must point
   *  at exactly one authoritative durable output location before it can enter the registry. */
  private assertDurableOutput(task: BackgroundTask): void {
    const kind = task.outputLocation?.kind;
    const valid =
      (task.kind === "process" && kind === "file") ||
      (task.kind === "agent" && kind === "conversation") ||
      (task.kind === "workflow" && kind === "workflow-run") ||
      (task.kind === "code" && kind === "code-run") ||
      (task.kind === "mcp" && (kind === "store" || kind === undefined)) ||
      (task.kind === "question" && kind === undefined);
    if (!valid) {
      throw new Error(`Background ${task.kind} tasks require their canonical durable output location.`);
    }
    if ((kind === "conversation" || kind === "workflow-run" || kind === "code-run") && this.store === undefined) {
      throw new Error(`Background ${task.kind} tasks require an attached durable session store.`);
    }
  }

  /** Only this narrow interface is handed to server tools. */
  get remoteSpawner(): BackgroundSpawner | undefined {
    const environment = this.environment;
    if (!environment?.commands.durable || !this.persistence || !outputEnvironmentId(environment)) return;
    return {
      spawnCommand() { throw new Error("Local commands are disabled"); },
      submitCommand: async (target, command, cwd, path, parentAddress, toolCallId) => {
        if (target !== environment || !target.commands.durable) throw new Error("Durable commands unavailable on this environment");
        this.assertCanRegister();
        const taskId = generateTaskId("bash");
        const sandboxId = target.sandbox.id;
        const outputRef = taskOutputRef({ kind: "file", environment: target, path });
        if (outputRef?.kind !== "file" || !outputRef.environmentId) throw new Error("Missing durable output environment identity");
        const task: PersistedTask = {
          taskId, command, description: "bash: " + command.slice(0, 50), parentAddress, toolCallId,
          kind: "process", status: "running", startedAt: this.now(), endedAt: null, exitCode: null,
          schemaVersion: 2, revision: 1, outputRef,
        };
        this.ghosts.set(taskId, task);
        let handle;
        try {
          handle = await target.commands.start(command, { cwd, outputFile: path, retainOutput: false });
          const record = { ...task, process: { sandboxId, pid: handle.pid } };
          this.ghosts.set(taskId, record);
          await this.enqueuePersist(record, true);
          await handle.disconnect();
          this.emitStarted(publicTaskInfo(record));
          return taskId;
        } catch (error) {
          await handle?.kill().catch(() => false);
          this.ghosts.delete(taskId);
          throw error;
        }
      },
    };
  }

  private activeTaskCount(): number {
    let count = 0;
    if (this.remoteOnly) for (const task of this.ghosts.values()) if (!isPersistedTaskTerminal(task.status)) count++;
    for (const entry of this.tasks.values()) if (!TERMINAL_STATUSES.has(entry.status)) count++;
    return count;
  }

  getTask(taskId: string): BackgroundTaskInfo | undefined {
    const entry = this.tasks.get(taskId);
    if (entry !== undefined) return this.toInfo(entry);
    const ghost = this.ghosts.get(taskId);
    return ghost === undefined ? undefined : publicTaskInfo(ghost);
  }

  /** Find the task spawned by one assistant tool call. `toolCallId` is provider-scoped, so the
   *  parent conversation address is part of the identity. Used internally by cold recovery;
   *  the model knows a task by the stable task id its notices carry. */
  findByOrigin(parentAddress: string, toolCallId: string): BackgroundTaskInfo | undefined {
    for (const entry of this.tasks.values()) {
      if (entry.task.parentAddress === parentAddress && entry.task.toolCallId === toolCallId) {
        return this.toInfo(entry);
      }
    }
    for (const task of this.ghosts.values()) {
      if (task.parentAddress === parentAddress && task.toolCallId === toolCallId) return publicTaskInfo(task);
    }
    return undefined;
  }

  /**
   * Past BACKGROUND workflow runs, newest first. A FOREGROUND workflow is a plain `Workflow`
   * tool call — its record is the conversation plus its journal shard — so it is not a task and
   * is not listed here (its shard stays resumable by runId).
   */
  listWorkflows(): readonly WorkflowSnapshot[] {
    const runs: WorkflowSnapshot[] = [];
    for (const info of this.list(false)) {
      const snap = taskToWorkflowSnapshot(info);
      if (snap !== undefined) runs.push(snap);
    }
    runs.sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
    return runs;
  }

  /** One background workflow run by runId, or undefined if this ledger has never seen it. */
  getWorkflow(runId: string): WorkflowSnapshot | undefined {
    return this.listWorkflows().find((run) => run.runId === runId);
  }

  /**
   * The background subagents in this ledger (live + reconciled ghosts). Foreground subagents are
   * plain `Agent` tool calls, so they are not here — same reason as `listWorkflows`.
   */
  listSubagents(): readonly SubagentRecord[] {
    const records: SubagentRecord[] = [];
    for (const info of this.list(false)) {
      const record = taskToSubagentRecord(info);
      if (record !== undefined) records.push(record);
    }
    return records;
  }

  /**
   * Reconcile orphaned work and report it as subagents: `reconcile()` writes the terminal status
   * back, and each reclassified subagent gets a warning on the session's sink so a host does not
   * have to poll for it. Returns the lost subagents (resume any with `Agent(resume="<id>", …)`).
   */
  async reconcileSubagents(): Promise<readonly SubagentRecord[]> {
    const lost: SubagentRecord[] = [];
    for (const info of await this.reconcile()) {
      const record = taskToSubagentRecord(info);
      if (record === undefined) continue;
      lost.push(record);
      await this.events?.emit({
        type: "warning",
        address: "main",
        sessionId: this.sessionId,
        message: `Background subagent "${record.agentId}" (${record.type}) was running when the previous process exited; marked lost. Resume with Agent(resume="${record.agentId}", ...).`,
      });
    }
    return lost;
  }

  /** Replace the session's environment list (after `Session.updateEnvironments`). */
  setEnvironments(environments: readonly Environment[]): void {
    this.environments = environments;
  }

  /** A process or a code task must retain its output environment through the final drain. */
  hasLiveProcessOn(environment: Environment): boolean {
    for (const entry of this.tasks.values()) {
      if (TERMINAL_STATUSES.has(entry.status)) continue;
      const location = entry.task.outputLocation;
      if (entry.task.executionEnvironment === environment || (location?.kind === "file" && location.environment === environment)) return true;
    }
    return false;
  }

  /** Resolve process control and output through the same uniquely identified environment.
   * A sandbox id alone is shared by unrelated SSH connections. */
  private recordedEnvironment(ref: Extract<NonNullable<BackgroundTaskInfo["outputRef"]>, { kind: "file" }>): Environment | undefined {
    if (!ref.environmentId) return;
    const matches = [...new Set([this.environment, ...this.environments])].filter(
      (env): env is Environment => !!env && outputEnvironmentId(env) === ref.environmentId,
    );
    return matches.length === 1 ? matches[0] : undefined;
  }

  private async restoreCommand(record: PersistedTask): Promise<boolean> {
    if (record.kind !== 'process' || !record.process || record.outputRef?.kind !== 'file') return false;
    const environment = this.recordedEnvironment(record.outputRef);
    if (!environment || environment.sandbox.id !== record.process.sandboxId) return false;
    if (this.remoteOnly && (!environment.commands.durable || record.monitor)) return false;
    const { pid } = record.process;
    const path = record.outputRef.path;
    const processes = await environment.commands.list().catch(() => []);
    const matches = processes.some(process => process.pid === pid && [process.cmd, ...process.args].join(' ').includes(path));
    if (record.monitor) { if (matches) await environment.commands.kill(pid).catch(() => false); return false; }
    try {
      const raw = (await environment.files.read(`${path}.exit`)).toString('utf8').trim();
      if (/^-?\d+$/.test(raw)) {
        const exitCode = Number(raw);
        const updated: PersistedTask = { ...record, exitCode, status: exitCode === 0 ? 'completed' : 'failed', endedAt: this.now(), revision: record.revision + 1, notificationQueuedAt: this.now() };
        this.ghosts.set(record.taskId, updated);
        await this.enqueuePersist(updated);
        this.emitTerminated(publicTaskInfo(updated));
        this.steerUnconfirmed(updated);
        return true;
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false; }
    if (!matches) return false;
    if (this.remoteOnly) return true;
    try {
      const handle = await environment.commands.connect(pid, { retainOutput: false });
      const task = new CommandBackgroundTask(async ({ signal, onStart }) => {
        let stopping: Promise<boolean> | undefined;
        const abort = () => { stopping ??= handle.kill(); };
        signal.addEventListener('abort', abort);
        if (signal.aborted) abort();
        try {
          await onStart?.(handle);
          const result = await handle.wait();
          return { ...result, timedOut: false, truncated: false, terminated: await stopping ?? false };
        } finally { signal.removeEventListener('abort', abort); }
      }, record.command, record.description, { environment, logPath: path, parentAddress: record.parentAddress, toolCallId: record.toolCallId });
      this.registerTask(task, record);
      this.ghosts.delete(record.taskId);
      return true;
    } catch { return false; }
  }

  /** Ask running tasks to recheck external state. Repeated requests may coalesce. */
  requestRefresh(): void {
    for (const entry of this.tasks.values()) {
      if (entry.status === "running") entry.task.requestRefresh?.();
    }
  }

  get refreshing(): boolean {
    for (const entry of this.tasks.values()) {
      if (entry.task.refreshing && !entry.terminalFired) return true;
    }
    return false;
  }

  /** A task must support resumption and have its latest snapshot committed before unload. */
  holdsSession(): boolean {
    for (const entry of this.tasks.values()) {
      if (entry.terminalFired) continue;
      if (entry.status !== "running" || !entry.task.canReleaseSession?.() ||
          entry.persistedRevision !== entry.revision) return true;
    }
    return false;
  }

  /** Newest first. Historical records are read on demand and never added to the live set. */
  async history(limit = 20, before?: number): Promise<{ data: readonly BackgroundTaskInfo[]; next?: number }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        (before !== undefined && (!Number.isSafeInteger(before) || before < 0))) throw new Error("Invalid task page");
    await this.flush();
    if (this.persistence?.history) {
      const page = await this.persistence.history(limit, before);
      return { ...page, data: page.data.map(publicTaskInfo) };
    }
    const tasks = this.list(false);
    const start = before ?? 0;
    return { data: tasks.slice(start, start + limit), ...(start + limit < tasks.length ? { next: start + limit } : {}) };
  }

  list(activeOnly = true, limit?: number): BackgroundTaskInfo[] {
    const result: BackgroundTaskInfo[] = [];
    for (const entry of this.tasks.values()) {
      // A settled task stays on the active list until its terminal effects fire: between the
      // status flip and the settle steer sits a persist await, and a holder that released the
      // session in that window would close it before the notice was queued — the wake run would
      // then speak to a closed session, its answer journaled but never told.
      if (activeOnly && TERMINAL_STATUSES.has(entry.status) && entry.terminalFired) continue;
      result.push(this.toInfo(entry));
      if (limit !== undefined && result.length >= limit) return result;
    }
    // Ghosts are all terminal (loaded from a prior process, then reconciled), so they only
    // surface when the caller wants terminal tasks too. Skip any now driven live.
    if (!activeOnly || this.remoteOnly) {
      for (const [id, task] of this.ghosts) {
        if (activeOnly && isPersistedTaskTerminal(task.status)) continue;
        if (this.tasks.has(id)) continue;
        result.push(publicTaskInfo(task));
        if (limit !== undefined && result.length >= limit) return result;
      }
    }
    return result;
  }

  /** Bind once to the session and original environment. Every cursor belongs to this source. */
  async outputSource(taskId: string): Promise<TaskOutputSource> {
    const entry = this.tasks.get(taskId);
    const info = this.getTask(taskId) ?? await this.persistence?.readTask(taskId);
    const ref = info?.outputRef;
    const track = (source: TaskOutputSource) => observable(source, () => this.getTask(taskId)?.status === "running");
    if (ref?.kind === "file") {
      const location = entry ? this.liveOutputLocation(entry) : this.restoredFile(ref);
      if (location?.kind !== "file") throw new Error("Task output file is unavailable");
      return track(fileOutput(location, () => {
        if (ref.environmentId && outputEnvironmentId(location.environment) !== ref.environmentId) {
          throw new Error("The original task output environment is unavailable.");
        }
      }));
    }
    if (ref?.kind === "conversation" || ref?.kind === "workflow-run" || ref?.kind === "code-run") {
      if (!this.store) throw new Error("Task output store is unavailable");
      return track(ref.kind === "conversation"
        ? conversationOutput(this.store, ref.address)
        : recordOutput(this.store, ref.address, ref.kind === "code-run"));
    }
    return snapshotOutput(async () => {
      const current = this.getTask(taskId) ?? info;
      if (!current) return;
      if (current.kind === "question") return current.answer;
      return this.definitions.get(current.kind)?.readOutput?.(current);
    });
  }

  async readOutput(taskId: string, maxBytes?: number): Promise<BackgroundTaskOutputSnapshot> {
    return (await this.outputSource(taskId)).snapshot(maxBytes);
  }

  async readOutputDelta(taskId: string, cursor?: string, maxBytes?: number): Promise<BackgroundTaskOutputDelta> {
    return (await this.outputSource(taskId)).read(cursor, maxBytes);
  }

  private liveOutputLocation(entry: ManagedTask): TaskOutputLocation | undefined {
    const location = entry.task.outputLocation;
    const ref = entry.outputRef;
    // A sandbox reference can be rebound to a different instance during restore.
    if (location?.kind === "file" && ref?.kind === "file" && ref.environmentId &&
        outputEnvironmentId(location.environment) !== ref.environmentId) {
      throw new Error("The original task output environment is unavailable.");
    }
    return location;
  }

  private restoredFile(ref: Extract<NonNullable<BackgroundTaskInfo["outputRef"]>, { kind: "file" }>): TaskFileLocation {
    const environment = this.recordedEnvironment(ref);
    if (!environment) throw new Error("The original task output environment is unavailable or ambiguous.");
    return { kind: "file", environment, path: ref.path };
  }

  async suppressTerminalNotification(taskId: string): Promise<void> {
    const entry = this.tasks.get(taskId);
    if (entry === undefined || entry.terminalNotificationSuppressed === true) return;
    entry.terminalNotificationSuppressed = true;
  }

  async stop(taskId: string, reason?: string): Promise<BackgroundTaskInfo | undefined> {
    const entry = this.tasks.get(taskId);
    if (!entry) {
      const record = this.ghosts.get(taskId);
      if (!record || record.kind !== 'process' || !record.process || record.outputRef?.kind !== 'file') return undefined;
      const environment = this.recordedEnvironment(record.outputRef);
      if (!environment || environment.sandbox.id !== record.process.sandboxId) return undefined;
      if (isPersistedTaskTerminal(record.status) && record.status !== 'lost') return publicTaskInfo(record);
      const processes = await environment.commands.list();
      const pid = record.process.pid;
      const path = record.outputRef.path;
      if (!processes.some(process => process.pid === pid && [process.cmd, ...process.args].join(' ').includes(path))) return publicTaskInfo(record);
      const terminated = await environment.commands.kill(pid);
      const updated: PersistedTask = { ...record, status: terminated ? 'killed' : 'failed', stopReason: terminated ? reason : COMMAND_NOT_STOPPED_REASON, endedAt: this.now(), revision: record.revision + 1, notificationQueuedAt: this.now() };
      this.ghosts.set(taskId, updated); await this.enqueuePersist(updated);
      const info = publicTaskInfo(updated); this.emitTerminated(info); this.steerUnconfirmed(updated); return info;
    }
    const trimmedReason = reason?.trim();
    const stopReason = trimmedReason === undefined || trimmedReason.length === 0 ? undefined : trimmedReason;

    if (TERMINAL_STATUSES.has(entry.status)) {
      return this.toInfo(entry);
    }

    entry.stopReason = stopReason;
    entry.abortController.abort(stopReason);

    // Wait up to 5s for the lifecycle path to settle, then SIGKILL. Waiting on
    // lifecyclePromise lets a natural completion win the race over the kill.
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const graceful = await Promise.race([
      entry.lifecyclePromise.then(() => true, () => true),
      new Promise<false>((resolve) => {
        graceTimer = setTimeout(() => resolve(false), SIGTERM_GRACE_MS);
      }),
    ]);
    if (graceTimer !== undefined) clearTimeout(graceTimer);

    if (TERMINAL_STATUSES.has(entry.status)) {
      return this.toInfo(entry);
    }

    // `graceful: false` adds no second escalation step here — the task's own backend already
    // escalated when the signal fired. What is left is to record the terminal status.
    const unconfirmed = !graceful && entry.task.kind === "process";
    await this.settleTask(entry, { status: unconfirmed ? "failed" : "killed", stopReason: unconfirmed ? COMMAND_NOT_STOPPED_REASON : stopReason });
    return this.toInfo(entry);
  }

  async stopAll(reason?: string): Promise<readonly BackgroundTaskInfo[]> {
    const ids = Array.from(this.tasks.keys());
    const results = await Promise.all(ids.map((id) => this.stop(id, reason)));
    return results.filter((info): info is BackgroundTaskInfo => info !== undefined);
  }

  /**
   * Settle when the task reaches a terminal status, the timeout elapses, or `signal` aborts —
   * whichever comes first. Returns the task's status either way; the caller compares it against
   * the terminal set to tell "it finished" from "I stopped waiting".
   *
   * `signal` matters because the timeout can be up to an hour: without it a blocking waiter
   * outlives the turn that started it, and the loop's post-abort grace window has to shoot the
   * tool down with a synthetic error instead of letting it return cleanly.
   */
  async wait(taskId: string, timeoutMs = 30_000, signal?: AbortSignal): Promise<BackgroundTaskInfo | undefined> {
    const entry = this.tasks.get(taskId);
    if (!entry) return undefined;
    if (TERMINAL_STATUSES.has(entry.status) || signal?.aborted === true) {
      return this.toInfo(entry);
    }

    let terminalWaiter: (() => void) | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        new Promise<void>((resolve) => {
          terminalWaiter = resolve;
          entry.waiters.push(resolve);
        }),
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, timeoutMs);
        }),
        new Promise<void>((resolve) => {
          if (signal === undefined) return; // never settles — leaves the race to the other two
          onAbort = resolve;
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
      if (terminalWaiter !== undefined) {
        const index = entry.waiters.indexOf(terminalWaiter);
        if (index !== -1) entry.waiters.splice(index, 1);
      }
    }

    return this.toInfo(entry);
  }

  private async settleTask(entry: ManagedTask, settlement: BackgroundTaskSettlement): Promise<boolean> {
    entry.stopStallWatch?.();
    entry.stopStallWatch = undefined;
    if (TERMINAL_STATUSES.has(entry.status)) {
      if (entry.status === "killed" && settlement.status === "killed") {
        entry.endedAt = Math.max(this.now(), (entry.endedAt ?? 0) + 1);
        this.fireTerminalEffects(entry);
        this.resolveWaiters(entry);
      }
      return false;
    }
    if (entry.task.kind === "mcp" && !this.isTerminalNotificationSuppressed(entry.taskId)) entry.notificationQueuedAt = this.now();
    entry.status = settlement.status;
    entry.endedAt = this.now();
    entry.stopReason = settlement.stopReason ?? (settlement.status === "killed" ? entry.stopReason : undefined);
    // Persist the terminal status before firing effects so the durable record is written
    // before the run is observably done — a crash after this leaves a correct terminal record,
    // not a `running` one that reconcile would wrongly mark lost.
    await this.persistLive(entry);
    this.fireTerminalEffects(entry);
    this.resolveWaiters(entry);
    return true;
  }

  private resolveWaiters(entry: ManagedTask): void {
    for (const resolve of entry.waiters.splice(0)) resolve();
  }

  private fireTerminalEffects(entry: ManagedTask): void {
    if (entry.terminalFired) return;
    entry.terminalFired = true;
    const info = this.toInfo(entry);
    this.emitTerminated(info);
    this.steerTerminal(info);
  }

  private steerTerminal(info: BackgroundTaskInfo): void {
    if (this.isTerminalNotificationSuppressed(info.taskId)) return;
    this.steerSettled(info, buildTerminalSummary(info, { answer: this.answeredQuestionOutput(info) }));
  }

  /**
   * A finished question's answer.
   *
   * The ONE kind whose settle must carry its output. Every other kind's substance survives
   * the notification: a command's bytes are in its log file, a subagent's final message is in
   * its shard, a workflow's agent results are in its journal. A question's answer is the user
   * SPEAKING — unreproducible, and held nowhere but this process's memory. Leaving it out of
   * the settle would drop what the user said out of the conversation record entirely.
   *
   * Read straight off the task's own record — no buffer involved, so this stays synchronous
   * and `steerTerminal` never has to await (awaiting would reopen the suppression race that
   * going sync closed).
   */
  private answeredQuestionOutput(info: BackgroundTaskInfo): string | undefined {
    if (info.kind !== "question" || info.status !== "completed") return undefined;
    return info.answer !== undefined && info.answer.length > 0 ? info.answer : undefined;
  }

  /**
   * Open the ledger entry: a notification is owed from here until its `message.appended`
   * confirms it. Deliberately written AFTER the enqueue, not before — the write is the slow
   * part, and a crash between the two only costs a duplicate settle on reopen, whereas
   * enqueueing after a failed write would cost a silent loss.
   */
  private stampNotificationQueued(taskId: string): void {
    if (this.persistence === undefined) return;
    const entry = this.tasks.get(taskId);
    if (entry !== undefined) {
      entry.notificationQueuedAt = this.now();
      void this.persistLive(entry);
      return;
    }
    const ghost = this.ghosts.get(taskId);
    if (ghost === undefined) return;
    const updated: PersistedTask = { ...ghost, notificationQueuedAt: this.now(), revision: ghost.revision + 1 };
    this.ghosts.set(taskId, updated);
    void this.enqueuePersist(updated);
  }

  /** Close it: the settle is in the recipient's conversation and will never need resending. */
  private stampNotified(taskId: string): void {
    if (this.persistence === undefined) return;
    const entry = this.tasks.get(taskId);
    if (entry !== undefined) {
      if (entry.notifiedAt !== undefined) return;
      entry.notifiedAt = this.now();
      void this.persistLive(entry);
      return;
    }
    const ghost = this.ghosts.get(taskId);
    if (ghost === undefined || ghost.notifiedAt !== undefined) return;
    const updated: PersistedTask = { ...ghost, notifiedAt: this.now(), revision: ghost.revision + 1 };
    this.ghosts.set(taskId, updated);
    void this.enqueuePersist(updated);
  }

  private isTerminalNotificationSuppressed(taskId: string): boolean {
    return this.tasks.get(taskId)?.terminalNotificationSuppressed === true;
  }

  /** Steer a lost notification for a task reconciled on reopen, so the model learns its
   *  background work died with the previous process (the journaled tag is the settle record). */
  private steerLost(info: BackgroundTaskInfo): void {
    // A lost-notice can itself be lost — the ledger covers it on the same terms.
    this.steerSettled(info, `${info.description} was running when the previous process exited; marked lost.`);
  }

  /**
   * Resend a settle whose notification was queued but never confirmed — i.e. the process died
   * in the window between the enqueue and the recipient consuming it.
   *
   * Output survival is stated by `outputRef`, not inferred from task kind. Files, conversation
   * shards, and workflow journals all outlive this manager; an answered question is recovered
   * from the task record itself.
   */
  private steerUnconfirmed(task: PersistedTask): void {
    const answer = task.kind === "question" && task.status === "completed" ? task.answer : undefined;
    // The notice itself carries an answer or a result (they were persisted with the record), and
    // a log file outlives the process that wrote it. Nothing else survives to be told about.
    const readable =
      answer !== undefined ||
      task.outputRef?.kind === "file" ||
      ((task.kind === "agent" || task.kind === "workflow" || task.kind === "mcp") && task.result !== undefined);
    const note = readable
      ? "(Settled in an earlier process; its output is still available.)"
      : "(Settled in an earlier process; its output was not recorded.)";
    this.steerSettled(task, `${buildTerminalSummary(task, { outputReadable: readable, answer })}\n${note}`);
  }

  private emitStarted(info: BackgroundTaskInfo): void {
    void this.events?.emit({ address: this.address, sessionId: this.sessionId, type: "background.task.started", info });
  }

  private emitTerminated(info: BackgroundTaskInfo): void {
    void this.events?.emit({ address: this.address, sessionId: this.sessionId, type: "background.task.terminated", info });
  }

  private toInfo(entry: ManagedTask): BackgroundTaskInfo {
    const { outputRef } = entry;
    const base: BackgroundTaskInfoBase = {
      taskId: entry.taskId,
      ...(entry.task.parentAddress !== undefined ? { parentAddress: entry.task.parentAddress } : {}),
      ...(entry.task.toolCallId !== undefined ? { toolCallId: entry.task.toolCallId } : {}),
      description: entry.task.description,
      status: entry.status,
      startedAt: entry.startedAt,
      endedAt: entry.endedAt,
      stopReason: entry.stopReason,
      terminalNotificationSuppressed: entry.terminalNotificationSuppressed,
      timeoutMs: entry.task.timeoutMs,
      ...(outputRef !== undefined ? { outputRef } : {}),
      ...(entry.outputStatus?.incomplete ? { outputIncomplete: true } : {}),
    };
    return entry.task.toInfo(base);
  }
}

/** Identity + fine-grained status attrs for a settle notification, per task kind. */
function settleIdentity(info: BackgroundTaskInfo): { agentId?: string; runId?: string; status?: string } {
  if (info.kind === "agent") {
    return { agentId: info.agentId, status: info.agentStatus ?? subagentStatusFromTask(info.status) };
  }
  if (info.kind === "workflow") {
    return { runId: info.runId, status: info.runStatus ?? workflowStatusFromTask(info.status) };
  }
  return {};
}

/** Coarse fallback when the run didn't report its own status (e.g. timed out, killed). */
function subagentStatusFromTask(status: BackgroundTaskStatus): string {
  return status === "completed"
    ? "completed"
    : status === "paused"
      ? "paused"
      : status === "killed"
        ? "cancelled"
        : status === "lost"
          ? "lost"
          : "error";
}

function workflowStatusFromTask(status: BackgroundTaskStatus): string {
  return status === "completed" ? "completed" : status === "killed" || status === "lost" ? "aborted" : "failed";
}

interface TerminalSummaryOptions {
  /** False when the log no longer exists to be read, so naming it would send the model after
   *  nothing. */
  readonly outputReadable?: boolean;
  /** A completed question's answer: the user's own words, carried whole. */
  readonly answer?: string;
}

function buildTerminalSummary(info: BackgroundTaskInfo, options: TerminalSummaryOptions = {}): string {
  if (isMonitorInfo(info)) return buildMonitorSummary(info);
  // Exit code is a process fact; the other kinds report their outcome through `status`.
  const exit = info.kind === "process" && info.exitCode !== null ? ` (exit code ${String(info.exitCode)})` : "";
  const head =
    info.status === "timed_out"
      ? `${info.description} timed out${exit}.`
      : info.stopReason
        ? `${info.description} ${info.status === "killed" ? "was killed" : info.status}${exit}: ${info.stopReason}.`
        : `${info.description} ${info.status}${exit}.`;
  const logPath = info.outputRef?.kind === "file" ? info.outputRef.path : undefined;
  const lines = [head];
  if (info.outputIncomplete) lines.push("The output log is incomplete. Some output could not be saved.");
  if (logPath !== undefined) lines.push(`output_log: ${logPath}`);

  const answer = options.answer;
  if (answer !== undefined) {
    lines.push("[answer]", answer);
    return lines.join("\n");
  }

  if (info.outputRef?.kind === "code-run") lines.push(`Use BackgroundOutput with task_id ${info.taskId} for the full program output.`);
  const result = info.kind === "agent" || info.kind === "workflow" || info.kind === "mcp" || info.kind === "code" ? info.result : undefined;
  if (result !== undefined) {
    // The result is the sub-agent's or the script's text, not ours: it must not be able to
    // close the tag it sits in.
    lines.push(`<result>\n${result.replaceAll("</result>", "&lt;/result>")}\n</result>`);
    return lines.join("\n");
  }

  if (logPath !== undefined && (options.outputReadable ?? true)) lines.push("Read the log file above for its output.");
  return lines.join("\n");
}

/** A monitor's events already reached the conversation; its settle says how the stream ended
 *  and where its stdout and stderr are, for `Read`. */
function buildMonitorSummary(info: Parameters<typeof monitorTerminalHead>[0]): string {
  const lines = [monitorTerminalHead(info)];
  if (info.outputRef?.kind === "file") lines.push(`output_log: ${info.outputRef.path}`);
  lines.push(`stderr_log: ${info.monitor.stderrPath}`);
  return lines.join("\n");
}

export { isBackgroundTaskTerminal };
