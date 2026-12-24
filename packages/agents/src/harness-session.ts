import type { DeepReadonly } from "./deep-freeze.ts";
import { ExtensionCapability } from "./extensions/index.ts";
import type { ExtensionDefinition, ExtensionRuntime } from "./extensions/index.ts";
import { closeDeadlines } from "./harness-test-hooks.ts";
import { HarnessConfigError, SessionPolicyViolationError } from "./errors.ts";
import type { HarnessEnvironmentChange, SessionBindingKey } from "./harness-options.ts";
import type { SessionRunOverrides } from "./session-agents.ts";
import { environmentInputOf } from "./session-setup.ts";
import {
  Agent,
  BackgroundManager,
  DEFAULT_ADDRESS,
  EnvironmentTableError,
  ListenerSink,
  Runner,
  Session,
  SessionBusyError,
  SessionClosedError,
  SessionInterruptedError,
  SessionNotInterruptedError,
  SessionProjection,
  SteerTargetNotFoundError,
  agentEventFromRecord,
  createExtensionCommandRegistry,
  emptyUsage,
  invalidEnvironmentName,
  isAbortError,
  isGuardrailTripwireError,
  steerMessageFromRecord,
} from "operon-agents-core";
import type {
  AgentEvent,
  AgentEventListener,
  AgentInput,
  ApprovalRequest,
  ApprovalRequestOptions,
  ApprovalResponse,
  ChatModel,
  CommandRegistry,
  CommandResult,
  CompactionService,
  DirectoryEntry,
  Environment,
  GoalStore,
  GuardrailTripwireError,
  HookDef,
  InterruptAnswer,
  PendingRunInterrupt,
  PermissionMode,
  PlanMode,
  PluginManager,
  ProjectionListener,
  ProjectionObservation,
  QuestionRequest,
  RunOptions,
  QuestionResult,
  Responder,
  RunHandle,
  RunResult,
  SessionConfig,
  SessionSnapshot,
  SkillsService,
  SnapshotOptions,
  SteerMessage,
  SteerOptions,
  SteerOrigin,
  SteerReceipt,
  ThinkingLevel,
  TodoItem,
  TodoStore,
  McpSessionService,
  HookEngine,
} from "operon-agents-core";

export type ApprovalHandler = (
  request: ApprovalRequest,
  options?: ApprovalRequestOptions,
) => Promise<ApprovalResponse> | ApprovalResponse;
export type QuestionHandler = (
  request: QuestionRequest,
  options?: { readonly signal?: AbortSignal },
) => Promise<QuestionResult> | QuestionResult;

export type HarnessSessionState = "idle" | "running" | "interrupted" | "closed";

/** A slash command as listed by `HarnessSession.listCommands`. */
export interface CommandInfo {
  readonly name: string;
  readonly aliases: readonly string[];
  readonly description: string;
}

export interface HarnessSessionStatus {
  readonly state: HarnessSessionState;
  readonly activeTurnId: string | null;
  readonly hasQueuedMessages: boolean;
  readonly gated: boolean;
}

/** A `Responder` whose approval/question handlers can be swapped at runtime (last-wins). */
export class MutableResponder implements Responder {
  approvalHandler: ApprovalHandler | undefined;
  questionHandler: QuestionHandler | undefined;

  /** No handler ⇒ not a live approver ⇒ the run interrupts durably (resume later via
   *  `HarnessSession.respond`) instead of auto-rejecting the tool. */
  isLiveApprover(): boolean {
    return this.approvalHandler !== undefined;
  }

  /** Same rule for questions: no handler ⇒ nobody attached ⇒ AskUserQuestion suspends durably
   *  (the question is on the paused run's pending list) instead of being dismissed unanswered. */
  isLiveQuestioner(): boolean {
    return this.questionHandler !== undefined;
  }

  async requestApproval(request: ApprovalRequest, options?: ApprovalRequestOptions): Promise<ApprovalResponse> {
    if (this.approvalHandler) return this.approvalHandler(request, options);
    return { decision: "rejected", feedback: "No approval handler registered on this session." };
  }

  async requestQuestion(request: QuestionRequest, options?: { readonly signal?: AbortSignal }): Promise<QuestionResult> {
    if (this.questionHandler) return this.questionHandler(request, options);
    return null;
  }
}

/**
 * Ergonomic per-session facade. Run-driving methods (`prompt`/`steer`/`followUp`/`cancel`/
 * `onEvent`/approval handlers) live here; everything else delegates to the core
 * `Session` (reachable via `.core` for anything not surfaced).
 */
export class HarnessSession<TContext = unknown> {
  readonly id: string;
  readonly workDir: string;
  /** The owner this session is partitioned under, when it has one. */
  readonly ownerKey: string | undefined;
  /** The configuration this session was assembled with: its own setup over the harness defaults.
   *  A snapshot of the open — `setModel` and the other setters do not rewrite it. */
  readonly config: DeepReadonly<SessionConfig>;
  /** The kinds of live object this session depends on being provided again when it is reopened. */
  readonly requires: readonly SessionBindingKey[];
  /** @internal A local timer cannot recreate dependencies handed to just one open. */
  readonly hasCallerBindings: boolean;
  /** The underlying core session — escape hatch for the full control plane. */
  readonly core: Session;
  /**
   * The session's event stream folded into state. The consumer split: `onEvent` serves
   * events-as-events (tracing, telemetry); the projection serves state — a late-joining
   * consumer calls `observeProjection()` and gets an exact history/live seam (no loss,
   * no duplicates, no dedup).
   * Attached before the session's first run — see docs/architecture.md §2.3.
   */
  readonly projection: SessionProjection;

  private readonly agent: Agent<TContext>;
  private readonly runner: Runner<TContext>;
  private readonly events: ListenerSink;
  private readonly responder: MutableResponder;
  private readonly onClosed: (id: string) => void | Promise<void>;
  private runContext: TContext | undefined;
  /** Barrier gate (docs/architecture.md §5.5): while set, no NEW run starts on this
   *  session — prompt/respond park at it, promptStream starts lazily behind it. The in-flight
   *  run is never touched. */
  private runGate: { readonly released: Promise<void>; release(): void } | undefined;
  /** Held from construction until the harness has finished wiring this session: no run starts
   *  before the host's open listeners have subscribed. Independent of `runGate`, which a reshape
   *  barrier takes and releases on its own schedule. */
  private birthHold: { readonly released: Promise<void>; release(): void } | undefined;
  /**
   * Every run this facade has begun and not yet seen settle, by its controller. More than one
   * entry means runs are queued behind the core's run lock (`prompt` while a turn is in flight):
   * "busy" is this set being non-empty, `cancel()` aborts ALL of them, and the barrier's
   * quiescence is ALL of them settling — tracking only the last-begun run would abort the
   * queued one and leave the running one untouched.
   */
  private readonly runs = new Map<AbortController, { readonly settled: Promise<void>; resolve(): void }>();
  private lastSpend?: RunResult["executionUsage"];

  /** The most recently settled run on this live session, including its descendants. */
  get lastExecutionUsage(): RunResult["executionUsage"] { return this.lastSpend; }

  /** open → closing (runs being drained, resources going down) → closed. Never goes back. */
  private lifecycle: "open" | "closing" | "closed" = "open";
  /** The one close in flight (or finished): every `close()` call returns THIS promise. */
  private closing: Promise<void> | undefined;
  /** Resolves the moment close() begins — what wakes a caller parked at the barrier gate so it
   *  can fail with the closed error instead of hanging on a gate nobody will release. */
  private notifyClosing!: () => void;
  private readonly closingNotified = new Promise<void>((resolve) => {
    this.notifyClosing = resolve;
  });
  /** A wake is already scheduled on the microtask queue; more enqueues fold into it. */
  private wakeScheduled = false;
  private readonly runOverrides: SessionRunOverrides<TContext>;
  /** The permission modes the harness's policy allows; undefined when it does not restrict them. */
  private readonly allowedModes: readonly PermissionMode[] | undefined;

  constructor(args: {
    core: Session;
    agent: Agent<TContext>;
    runner: Runner<TContext>;
    events: ListenerSink;
    responder: MutableResponder;
    projection: SessionProjection;
    workDir: string;
    ownerKey?: string;
    config: SessionConfig;
    requires: readonly SessionBindingKey[];
    hasCallerBindings?: boolean;
    allowedModes?: readonly PermissionMode[];
    context?: TContext;
    runOverrides: SessionRunOverrides<TContext>;
    onClosed: (id: string) => void | Promise<void>;
  }) {
    this.core = args.core;
    this.id = args.core.id;
    this.projection = args.projection;
    this.workDir = args.workDir;
    this.ownerKey = args.ownerKey;
    this.config = args.config;
    this.requires = args.requires;
    this.hasCallerBindings = args.hasCallerBindings ?? false;
    this.allowedModes = args.allowedModes;
    let releaseBirth!: () => void;
    this.birthHold = { released: new Promise<void>((resolve) => { releaseBirth = resolve; }), release: releaseBirth };
    this.agent = args.agent;
    this.runner = args.runner;
    this.events = args.events;
    this.responder = args.responder;
    this.runContext = args.context;
    this.runOverrides = args.runOverrides;
    this.onClosed = args.onClosed;
    // Nothing drains a queue that fills while the session sits idle — the run loop's
    // turn-boundary drain only exists while a run is in flight. Without this, a background
    // task settling minutes after its spawning turn ended (the normal case: spawning to the
    // background is precisely how a turn stops waiting) would leave its result queued until
    // the user happened to prompt again.
    this.core.steer.setIdleWakeListener(() => this.scheduleIdleWake());
  }

  /**
   * Start a turn to consume queued follow-ups, once the current synchronous work is done.
   *
   * Deferred to a microtask for two reasons: several enqueues in one stack fold into a single
   * wake, and a settle that lands in a finishing run's own stack sees its run already
   * cleared. Re-checked at fire time because either can change in between — and re-checked
   * again after every run, since the queue may have filled during one whose drain had passed.
   */
  private scheduleIdleWake(): void {
    if (this.wakeScheduled) return;
    this.wakeScheduled = true;
    queueMicrotask(() => {
      this.wakeScheduled = false;
      if (this.closed || this.core.interrupted !== false) return;
      // Held at a barrier: stand down instead of parking a drain run at the gate (stacked
      // parked drains would race on release). `release()` re-schedules this wake.
      if (this.gated) return;
      // A run in flight drains at its own turn boundary; an interrupted one must be resumed,
      // not talked over.
      if (this.hasActiveRuns()) return;
      // Either channel counts. A "steering" item is an interruption of work in flight, but with
      // nothing in flight there is nothing to interrupt — it is simply the next input, and the
      // turn picks it up at the top of its first step (`AgentTurn` drains it before the model
      // call), just as the follow-up queue is drained before the turn starts.
      if (!this.core.steer.hasItems()) return;
      // No input: the queue IS the prompt for this turn.
      this.startWakeRun();
    });
  }

  /** Not open: closing or closed. Every run entry point refuses from here on. */
  private get closed(): boolean {
    return this.lifecycle !== "open";
  }

  /**
   * Park at the barrier gate until released — or until this session starts closing, in which
   * case fail with the closed error rather than wait on a gate no coordinator will release.
   * Re-checked in a loop: a new hold can land between a release and this task resuming.
   */
  private async parkAtGate(): Promise<void> {
    while (this.gated) {
      await Promise.race([(this.birthHold ?? this.runGate)!.released, this.closingNotified]);
      if (this.closed) throw new SessionClosedError(this.id);
    }
  }

  /** Held at birth, or by a reshape barrier: new runs wait. */
  private get gated(): boolean {
    return this.runGate !== undefined || this.birthHold !== undefined;
  }

  /** Harness-internal: the session is wired, let it run. Anything queued meanwhile drains on the
   *  normal idle-wake path. */
  releaseBirthHold(): void {
    const hold = this.birthHold;
    if (hold === undefined) return;
    this.birthHold = undefined;
    hold.release();
    this.scheduleIdleWake();
  }

  /** Current runtime-only application context supplied to Agent callbacks. */
  get context(): TContext | undefined {
    return this.runContext;
  }

  get status(): HarnessSessionStatus {
    return {
      state: this.closed
        ? "closed"
        : this.hasActiveRuns()
          ? "running"
          : this.core.interrupted !== false
            ? "interrupted"
            : "idle",
      activeTurnId: this.core.steer.activeTurn,
      hasQueuedMessages: this.core.steer.hasItems(),
      gated: this.gated,
    };
  }

  /** Durable approvals / tool inputs awaiting answers, including after a reopen where the
   *  historical `turn.paused` event itself is no longer live in Projection. */
  pendingInterruptions(): Promise<readonly PendingRunInterrupt[]> {
    return this.core.pendingInterruptions();
  }

  /** Replace the runtime-only context used by subsequent prompt/respond calls. */
  setContext(context: TContext | undefined): void {
    this.runContext = context;
  }

  // ── Run driving (the methods core Session does not have) ──

  private idleSince = Date.now();
  private commandsInFlight = 0;

  /** @internal A warm resume also starts a new idle window. */
  noteActivity(): void { this.idleSince = Date.now(); }

  /** Release only a quiet instance. No await between the last check and the closing transition.
   * Durable interruptions can resume from the store. Live questions still have a running turn. */
  async tryUnload(idleMs = 0): Promise<boolean> {
    if (this.closed || this.gated || this.hasActiveRuns() || this.core.hasRunLockUsers ||
        this.commandsInFlight || this.core.steer.hasItems() || this.core.steer.activeTurn ||
        this.background?.holdsSession() || (this.core.interrupted && !this.core.store)) {
      this.noteActivity();
      return false;
    }
    if (Date.now() - this.idleSince < idleMs) return false;
    await this.close();
    return true;
  }

  /** Count `work` as a run of this session until it settles. Registered synchronously: a cancel()
   *  or close() on the caller's next line must find it. */
  private async whileRunning<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let resolve!: () => void;
    const settled = new Promise<void>((done) => { resolve = done; });
    this.runs.set(controller, { settled, resolve });
    try {
      return await work(controller.signal);
    } finally {
      this.runs.delete(controller);
      resolve();
      this.noteActivity();
      // Input can arrive after the last drain while this run still counts as active. Every
      // entry point must recheck on exit; the wake itself respects pauses, gates and other runs.
      this.scheduleIdleWake();
    }
  }

  /**
   * One run of the agent, however it is started. Facade contract: a guardrail tripwire resolves as
   * a terminal RunResult (the low-level Runner still throws — OpenAI parity), so callers branch on
   * `result.status`, no try/catch.
   */
  private drive(start: (options: RunOptions<TContext> & { readonly session: Session }) => Promise<RunResult>): Promise<RunResult> {
    return this.whileRunning(async (signal) => {
      try {
        const result = await start({ session: this.core, signal, context: this.runContext, ...this.runOverrides });
        this.lastSpend = result.executionUsage;
        return result;
      } catch (error) {
        if (isGuardrailTripwireError(error)) return this.guardrailBlocked(error);
        throw error;
      }
    }) as Promise<RunResult>;
  }

  /** A run is in flight or queued behind the core's run lock. */
  private hasActiveRuns(): boolean {
    return this.runs.size > 0;
  }

  /** Settles when every run begun so far has settled (trivially, when idle). */
  private allRunsSettled(): Promise<void> {
    return Promise.all([...this.runs.values()].map((run) => run.settled)).then(() => undefined);
  }

  /**
   * Barrier support (docs/architecture.md §5.5): refuse NEW runs until released and
   * report when this session reaches its run boundary. Installing the gate is synchronous — a
   * coordinator gates every affected session FIRST, then awaits quiescence, so the set of
   * running sessions only shrinks. The in-flight run (if any) is never signaled or aborted;
   * `quiescent` settles when it finishes on its own. `release` is idempotent and always safe —
   * a coordinator calls it in a finally so a failed barrier leaves nothing held.
   */
  holdAtBoundary(): { readonly quiescent: Promise<void>; release(): void } {
    let releaseGate!: () => void;
    const released = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const gate = { released, release: releaseGate };
    this.runGate = gate;
    const quiescent = this.allRunsSettled();
    return {
      quiescent,
      release: () => {
        if (this.runGate === gate) this.runGate = undefined;
        gate.release();
        // Anything queued while held drains on the normal idle-wake path.
        this.scheduleIdleWake();
      },
    };
  }

  /** Run a turn to completion. Serialized with other runs on this session. */
  async prompt(input: AgentInput): Promise<RunResult> {
    this.assertCanSendPrompt(input);
    this.drainFollowUpsAhead();
    return this.runPrompt(input);
  }

  /** Messages can go in while running or idle, but not past a question waiting for its answer. */
  private assertCanSendPrompt(input: AgentInput): void {
    // A wake run consumes previously accepted input. A prompt can also retry an
    // uncertain read under the run lock, while synchronous steering has to wait.
    if ((Array.isArray(input) && input.length === 0) || this.core.interrupted === undefined) {
      if (this.closed) throw new SessionClosedError(this.id);
      return;
    }
    this.assertCanSend();
  }

  private assertCanSend(): void {
    if (this.closed) throw new SessionClosedError(this.id);
    if (this.core.interrupted !== false && !this.hasActiveRuns()) throw new SessionInterruptedError(this.id);
  }

  /** Follow-ups accepted before this prompt go first: they get a run ahead of it on the lock. */
  private drainFollowUpsAhead(): void {
    if (!this.closed && this.core.steer.fenceUserFollowUps()) this.startWakeRun();
  }

  /** A run with no input of its own, whose prompt is whatever is queued. Nobody awaits it, so its
   *  failures are reported on the event stream. */
  private startWakeRun(): void {
    const reportFailure = (message: string): void => {
      void this.events.emit({ type: "error", message, address: DEFAULT_ADDRESS, sessionId: this.id });
    };
    // The caller has checked that the session is open; what was accepted is waiting to be run.
    void this.runPrompt([]).then(
      (result) => { if (result.status === "error") reportFailure(result.error.message); },
      (error: unknown) => { if (!isAbortError(error)) reportFailure(error instanceof Error ? error.message : String(error)); },
    );
  }

  private async runPrompt(input: AgentInput): Promise<RunResult> {
    // Barrier gate: park until released (a hold is "wait", not "fail") — unless the session
    // closes meanwhile, which is the one thing that turns the wait into a failure.
    if (this.gated) await this.parkAtGate();
    return this.drive((options) => this.runner.run(this.agent, input, options));
  }

  /**
   * Hand a message to the frame running at `address` in this session (`main` for the root agent,
   * `main/<agentId>` for a subagent). Throws `SteerTargetNotFoundError` when nobody is there, and
   * the usual errors when the session is closed or waiting for an answer. The seam an
   * out-of-process coordinator uses to address a specific subagent.
   *
   * The receipt's `journaled` settles once the `steer.queued` record is on disk — the moment a
   * caller may answer "accepted" to someone else and mean it survives a crash. A running frame
   * drains the message at its next boundary; an idle root frame is woken to take it.
   */
  steerTo(address: string, content: string, origin: SteerOrigin, options?: SteerOptions): SteerReceipt {
    this.assertCanSend();
    // A run in flight drains its own queues, so handing the message to the frame is enough.
    // A resume is already running while the durable interruption still exists.
    if (this.hasActiveRuns()) {
      const receipt = this.core.steerTo(address, content, origin, options);
      if (receipt === undefined) throw new SteerTargetNotFoundError(this.id, address);
      return receipt;
    }
    // Idle: only the root frame can be woken. A subagent whose frame has ended is not a teammate
    // waiting for mail — it is a finished delegation, and only the parent that delegated it can
    // decide to continue it (`Agent(resume=...)`). Its store, capabilities, permissions and
    // lifetime are all the parent's; there is no independent agent here to start.
    if (address !== DEFAULT_ADDRESS) throw new SteerTargetNotFoundError(this.id, address);
    // Queue it and let the idle-wake listener start the turn. Going through the bus (rather
    // than synthesizing a prompt here) is what gives the message its `steer.queued` record and
    // a `steerId` on its journal record, same as every other producer.
    return this.core.steer.steer(content, origin, options);
  }

  /** @internal Resolve an outstanding delivery against the durable root journal. A
   * cancellation or guardrail discard closes it just like a consumed message. */
  async readSteer(id: string, since?: number): Promise<SteerMessage | "settled" | undefined> {
    const store = this.core.store;
    if (!store) return undefined;
    await this.core.flushEvents();
    let after: string | undefined;
    do {
      const page = await store.readRecordPage({ order: "desc", limit: 64, address: "main", after });
      for (const { record } of page.data) {
        // Allow for a clock that was set back in between.
        if (since !== undefined && record.time !== undefined && record.time < since - 60_000) return undefined;
        const event = agentEventFromRecord(record, this.id);
        if (event?.type === "steer.discarded" && event.steerId === id) return "settled";
        if (event?.type === "message.appended" && event.origin && "steerId" in event.origin && event.origin.steerId === id) return "settled";
        if (event?.type === "steer.queued" && event.steerId === id) return steerMessageFromRecord(record);
      }
      after = page.next;
    } while (after !== undefined);
    return undefined;
  }

  /**
   * Put a message whose `steer.queued` record ALREADY exists back on the bus.
   *
   * For whoever holds a reopened session and finds, in its log, accepted messages no turn ever
   * consumed — a `steer.queued` with no `message.appended` carrying its `steerId`. That happens
   * when acceptance and execution are different processes (a managed API node writes the record,
   * a worker runs it later, possibly on another machine) or when the process that accepted a
   * message died before a turn drained it. Nothing is journaled again: the record and its
   * `steer.queued` event exist from the first acceptance. Run state is read NOW, not then — a
   * running turn drains it at its next boundary, an idle session is woken to take it.
   */
  requeue(item: SteerMessage): SteerReceipt {
    if (this.closed) throw new SessionClosedError(this.id);
    return this.core.steer.requeue(item);
  }

  /**
   * Settles when no run is in flight. Yields once first, so a run that an enqueue on the
   * previous line scheduled (the idle wake fires from a microtask) is counted as in flight
   * rather than missed. A run that starts afterwards is not waited for.
   */
  async whenIdle(): Promise<void> {
    await Promise.resolve();
    await this.allRunsSettled();
  }

  /**
   * Answer a durably-interrupted run and continue it. When a `prompt` returns `status:"interrupted"` — which
   * happens when no live approval handler is registered (`no live responder ⇒ durable`) — the run's
   * interruption control tree was persisted to the session store. This applies the
   * caller's `answers` (prefer `approvalId`; a unique `toolCallId` is also accepted), and continues the
   * run to its next stop. Works across processes as long as the reopened session shares the same
   * durable store. Same guardrail-facade contract as `prompt` (a tripwire resolves as a terminal
   * `RunResult`, not a throw).
   *
   * An answer is either a bare `ApprovalResponse` (shorthand for the common approval case) or a
   * discriminated `InterruptAnswer` — pass `{ kind: "input", data }` to answer a durable input
   * suspension (`ctx.suspend`), which the approval-only shorthand cannot express.
   *
   * After a failed resume, a retry uses the session's latest committed revision.
   * The runner checks that revision under the run lock before consuming answers.
   */
  async respond(answers: Record<string, ApprovalResponse | InterruptAnswer>): Promise<RunResult> {
    if (this.closed) throw new SessionClosedError(this.id);
    // Barrier gate first (a coordinator holding the barrier should not be resumed against —
    // the call parks here until release rather than failing; closing meanwhile does fail it).
    if (this.gated) await this.parkAtGate();
    if (this.hasActiveRuns()) throw new SessionBusyError(this.id, `session "${this.id}" already has an active run`);
    // Counted as running BEFORE the first await (past the gate). A host returning 202 from resume
    // can immediately observe `running`, and a concurrent steer joins this resumed turn instead
    // of seeing the previous pause while the resume acquires the run lock.
    return this.drive(async (options) => {
      const interruption = await this.core.currentInterruption();
      if (interruption === null) throw new SessionNotInterruptedError(this.id);
      // A bare ApprovalResponse (no `kind` — the common case) is shorthand for an approval answer.
      const discriminated = Object.fromEntries(Object.entries(answers).map(([id, answer]): [string, InterruptAnswer] => [
        id, isInterruptAnswer(answer) ? answer : { kind: "approval", ...answer },
      ]));
      return this.runner.resume(this.agent, { interruption, answers: discriminated }, options);
    });
  }

  /** End a durable pause without running a tool or calling the model. */
  async cancelInterruption(): Promise<void> {
    if (this.closed) throw new SessionClosedError(this.id);
    if (this.hasActiveRuns()) throw new SessionBusyError(this.id);
    if (this.core.interrupted === false) return;
    await this.whileRunning(() => this.core.cancelInterruption());
  }

  /** Streaming variant: iterate events, await `.completed` for the result. Refuses what `prompt`
   *  refuses, at once. Held at a barrier, the handle comes back immediately and the run starts
   *  on release. */
  promptStream(input: AgentInput): RunHandle<RunResult> {
    this.assertCanSendPrompt(input);
    this.drainFollowUpsAhead();
    let opened!: (stream: RunHandle<RunResult>) => void;
    let failed!: (error: unknown) => void;
    const stream = new Promise<RunHandle<RunResult>>((resolve, reject) => { opened = resolve; failed = reject; });
    const run = (): Promise<RunResult> => this.drive((options) => {
      const handle = this.runner.runStream(this.agent, input, options);
      opened(handle);
      return handle.completed;
    });
    const completed = this.gated ? this.parkAtGate().then(run) : run();
    // A run that never opened its stream fails the iteration too. Both promises are guarded, so a
    // caller that only iterates (or only awaits) does not trip an unhandled rejection.
    completed.catch(failed);
    stream.catch(() => undefined);
    return {
      async *[Symbol.asyncIterator](): AsyncGenerator<AgentEvent> { yield* await stream; },
      completed,
    };
  }

  /** Synthesize the terminal RunResult for a guardrail tripwire (facade contract). */
  private guardrailBlocked(error: GuardrailTripwireError): RunResult {
    this.lastSpend = error.executionUsage;
    return {
      status: "guardrail_blocked",
      finalAgent: error.agentName ?? this.agent.name,
      activeAddress: error.address ?? this.core.conversationHead()?.address ?? "main",
      output: "",
      messages: [],
      usage: error.executionUsage?.usage ?? error.usage ?? emptyUsage(),
      executionUsage: error.executionUsage,
      guardrail: {
        stage: error.stage,
        guardrail: error.guardrailName,
        ...(error.agentName !== undefined ? { agent: error.agentName } : {}),
      },
    };
  }

  /**
   * Inject a user message into the in-flight (or next) turn. The receipt's `steerId` is the
   * correlation key: a `steer.queued` event carries it now, and the consuming `message.appended`
   * event's `origin.steerId` matches it when the model actually sees the message; `journaled`
   * settles once the `steer.queued` record is durable.
   */
  steer(input: string): SteerReceipt {
    this.assertCanSend();
    return this.core.steer.steer(input, { kind: "user" });
  }

  /**
   * Send a user message without waiting for the answer: `prompt` that returns a receipt. It runs
   * as its own run, after the current turn finishes or right away on an idle session, so the
   * current run's result stays its own. Track it by the receipt's `steerId` (see `steer`).
   */
  followUp(input: string): SteerReceipt {
    this.assertCanSend();
    return this.core.steer.followUp(input);
  }

  /**
   * Take back a message sent with `steer` or `followUp` that the model has not seen, by the
   * receipt's `steerId`. False when it is too late. A `steer.discarded` event closes the message.
   */
  withdrawSteer(steerId: string): boolean {
    return this.core.steer.withdraw(steerId);
  }

  /**
   * Abort every run this session has accepted, the one in flight and any queued behind it, and
   * drop what the user queued for them. Cron fires, background results and other messages the user
   * did not write stay queued, and start a run of their own. Name one in `discard`, by the
   * `steerId` of its receipt, to drop it as well.
   */
  cancel(options: { readonly discard?: ReadonlySet<string> } = {}): void {
    this.core.steer.discardInstructions("cancelled", options.discard);
    for (const controller of [...this.runs.keys()]) controller.abort();
  }

  /** Subscribe to this session's event stream. Returns an unsubscribe fn. */
  onEvent(listener: AgentEventListener): () => void {
    return this.events.subscribe(listener);
  }

  // ── Projection (state-shaped consumers; see the `projection` field doc) ──

  /** Current folded state. Consumers that also need subsequent events should use
   *  `observeProjection()` for an atomic history/live seam. */
  snapshot(options?: SnapshotOptions): SessionSnapshot {
    return this.projection.snapshot(options);
  }

  /** Post-apply event feed: every delivered event's effect is already in `snapshot()`.
   *  Listeners must be synchronous — backpressure belongs to the transport. */
  subscribeProjection(listener: ProjectionListener): () => void {
    return this.projection.subscribe(listener);
  }

  /** Atomically subscribe to post-fold AgentEvents and capture the authoritative state at
   *  that boundary. Prefer this over coordinating `snapshot()` and `subscribeProjection()`
   *  manually in transports and UIs. */
  observeProjection(listener: ProjectionListener, options?: SnapshotOptions): ProjectionObservation {
    return this.projection.observe(listener, options);
  }

  /** Lightweight per-address summary (which agents exist, who is live/running). */
  directory(): DirectoryEntry[] {
    return this.projection.directory();
  }

  setApprovalHandler(handler: ApprovalHandler | undefined): void {
    this.responder.approvalHandler = handler;
  }

  setQuestionHandler(handler: QuestionHandler | undefined): void {
    this.responder.questionHandler = handler;
  }

  // ── Control plane (delegated to core Session) ──

  setModel(model: string | ChatModel): void {
    this.core.setModel(model);
  }
  setThinking(level: ThinkingLevel): void {
    this.core.setThinking(level);
  }
  /** In-memory switch is immediate; await the returned promise to confirm it was journaled.
   *  A mode the harness's policy does not allow is refused (`SessionPolicyViolationError`) — the
   *  policy holds for a running session as it does for a new one, whoever asks. */
  setPermissionMode(mode: PermissionMode): Promise<void> {
    if (this.allowedModes !== undefined && !this.allowedModes.includes(mode)) {
      return Promise.reject(new SessionPolicyViolationError(this.id, "permission.mode", `permission mode "${mode}" is not allowed here (allowed: ${this.allowedModes.join(", ") || "none"})`));
    }
    return this.core.setPermissionMode(mode);
  }
  /** The model this session runs on, as last set; undefined means the agent's own. */
  get modelSetting(): string | ChatModel | undefined {
    return this.core.modelSetting;
  }
  /** The thinking level this session runs at, as last set; undefined means the model's default. */
  get thinkingSetting(): ThinkingLevel | undefined {
    return this.core.thinkingSetting;
  }
  /** The permission mode in force right now — what a status line reads instead of tracking it. */
  get permissionMode(): PermissionMode | undefined {
    return this.core.permissionModeSetting;
  }

  // ── capability services ───────────────────────────────────────────────────────────────
  // The same accessors the core `Session` exposes, forwarded. There used to be one wrapper
  // method per operation here, mirroring one facade method per operation there — two layers
  // that had to be kept in step by hand every time a capability grew an operation. Forwarding
  // the SERVICE means a new operation needs no change in either layer.
  get goal(): GoalStore {
    return this.core.goal;
  }
  get plan(): PlanMode {
    return this.core.plan;
  }
  get skills(): SkillsService {
    return this.core.skills;
  }
  get plugins(): PluginManager {
    return this.core.plugins;
  }
  get compaction(): CompactionService {
    return this.core.compaction;
  }
  /** PROBE tier: absent without the background capability — see `Session.background`. */
  get background(): BackgroundManager | undefined {
    return this.core.background;
  }
  /** PROBE tier: absent without an MCP capability. */
  get mcp(): McpSessionService | undefined {
    return this.core.mcp;
  }

  // ── Conversation log (flat, linear) — read the record stream for transcript rendering ──
  getRecords(...args: Parameters<Session["getRecords"]>): ReturnType<Session["getRecords"]> {
    return this.core.getRecords(...args);
  }

  getAuditRecords(): ReturnType<Session["getAuditRecords"]> {
    return this.core.getAuditRecords();
  }

  // ── context introspection — where the model's window is spent, as of the last turn ──
  getContextBreakdown(): ReturnType<Session["getContextBreakdown"]> {
    return this.core.getContextBreakdown();
  }
  /** Where this session's tools run. A host uses it to run a command in the same place the agent
   *  does — one shell, one filesystem, one working directory. */
  get environment(): Environment {
    return this.core.environment;
  }
  /** Replace this open session's configured hooks for subsequent events. The change is in-memory only. */
  updateHooks(hooks: readonly HookDef[]): void {
    if (this.closed) throw new SessionClosedError(this.id);
    this.core.requireService<HookEngine>("user-hooks").updateHooks(hooks);
  }
  /**
   * Change what environments this session has — the one way its declaration changes (a reopen
   * that hands in different instances never does). Between runs only; the next request starts
   * a new cached prefix, and every agent is told what changed.
   */
  async updateEnvironments(change: HarnessEnvironmentChange): Promise<void> {
    for (const name of Object.keys(change.add ?? {})) {
      const invalid = invalidEnvironmentName(name);
      if (invalid !== undefined) throw new HarnessConfigError(`session "${this.id}": ${invalid}`);
    }
    try {
      await this.core.updateEnvironments({
        ...(change.add !== undefined ? { add: Object.entries(change.add).map(([name, value]) => environmentInputOf(name, value)) } : {}),
        ...(change.remove !== undefined ? { remove: change.remove } : {}),
        ...(change.update !== undefined ? { update: Object.entries(change.update).map(([name, fields]) => ({ name, ...fields })) } : {}),
        ...("subagentAccess" in change ? { subagentAccess: change.subagentAccess ?? null } : {}),
      });
    } catch (error) {
      if (error instanceof EnvironmentTableError) throw new HarnessConfigError(`session "${this.id}": ${error.message}`);
      throw error;
    }
  }
  /** The current todo list (the `TodoList` tool's latest state); empty without the todo capability. */
  getTodos(): readonly TodoItem[] {
    return this.core.service<TodoStore>("todo")?.get() ?? [];
  }
  /** Every slash command this session answers to — the static registry plus the ones its
   *  capabilities and extensions contribute — for a UI's palette and autocompletion. */
  listCommands(): readonly CommandInfo[] {
    return sharedCommands()
      .list(this.core)
      .map((command) => ({ name: command.name, aliases: command.aliases ?? [], description: command.description }));
  }

  // ── extensions — hot attach/detach on the live session (host API; never a model tool) ──
  /**
   * Add an extension mid-session. Applied at the next quiet point: immediately when idle,
   * at the run's stop boundary when one is in flight — its tools appear at the next run's
   * assembly. The change is journaled; it does NOT survive `sessions.resume` (re-attach, or
   * register it in `createHarness({ extensions })`, which every open re-evaluates). A definition
   * with a `harness` half is accepted only once registered — its service must already exist.
   */
  async attachExtension(definition: ExtensionDefinition): Promise<void> {
    await this.core.withRunLock(async () => {
      if (this.core.capabilities.some((cap) => cap.name === definition.id)) {
        throw new HarnessConfigError("Extension id conflicts with a capability: " + definition.id);
      }
      await this.extensionHost().attach(definition);
    });
  }
  /** Remove an extension mid-session: `session.end("detach")` fires, then its scope unwinds. */
  async detachExtension(extensionId: string): Promise<void> {
    await this.core.withRunLock(async () => {
      if (!this.extensionRuntime(extensionId)) throw new HarnessConfigError(`unknown extension "${extensionId}"`);
      await this.extensionHost().detach(extensionId);
    });
  }
  /** Ids of currently attached extensions, in mount order. */
  attachedExtensionIds(): readonly string[] {
    return this.attachedExtensions().map((extension) => extension.id);
  }
  /** Currently attached extensions with what each `uses`. */
  attachedExtensions(): readonly { readonly id: string; readonly uses: readonly string[] }[] {
    return this.extensionHost().runtimes.map((runtime) => ({ id: runtime.id, uses: runtime.definition.uses ?? [] }));
  }
  /** Run a slash command against this session: the static registry plus capability-contributed
   *  dynamic commands (extensions' `registerCommand`). Commands are the SERIALIZABLE control
   *  surface — what an out-of-process host (app-server RPC) uses where an in-process host
   *  reaches `extensionHandle()`. */
  async runCommand(input: string): Promise<CommandResult> {
    if (this.closed) throw new SessionClosedError(this.id);
    this.commandsInFlight++;
    try { return await sharedCommands().run(input, { session: this.core }); }
    finally { this.commandsInFlight--; this.noteActivity(); }
  }
  /** The control surface an extension published via `api.expose`; undefined when the extension
   *  is absent, detached, or exposed nothing. The generic replacement for per-feature session
   *  facade methods (e.g. cron's — see `cronExtension`). */
  extensionHandle<T = unknown>(extensionId: string): T | undefined {
    return this.extensionRuntime(extensionId)?.exposedHandle<T>();
  }
  private extensionRuntime(extensionId: string): ExtensionRuntime | undefined {
    return this.extensionHost().runtimes.find((runtime) => runtime.id === extensionId);
  }

  private extensionHost(): ExtensionCapability {
    const host = this.core.capabilities.find((cap): cap is ExtensionCapability => cap instanceof ExtensionCapability);
    if (!host) throw new HarnessConfigError("Extension host is closed.");
    return host;
  }

  /**
   * Close the session and release its resources. Order: stop accepting runs, abort the ones
   * accepted (in flight and queued) and wait for them to settle — their tools' finally blocks,
   * their journal writes — then detach the projection and take the core down. Every call
   * returns the SAME promise, so nobody returns while the teardown is still running.
   *
   * The wait for runs is bounded (`closeDeadlines.runSettleMs`, 5s): a run that ignores its abort signal
   * is logged and left behind, and the teardown continues — the deadline caps the wait for
   * runs, not the whole close (flushes and disposes carry their own deadlines).
   */
  close(): Promise<void> {
    if (this.closing !== undefined) return this.closing;
    this.lifecycle = "closing";
    this.notifyClosing();
    // Publish the closing transition on every handle before any cancellation
    // callback can re-enter the harness and start work on a sibling session.
    this.closing = Promise.resolve().then(() => this.runClose());
    return this.closing;
  }

  private async runClose(): Promise<void> {
    try {
      const settled = this.allRunsSettled();
      this.cancel();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = await Promise.race([
        settled.then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), closeDeadlines.runSettleMs);
        }),
      ]);
      clearTimeout(timer);
      if (timedOut) {
        this.core.logger.log("warn", "session close: runs still settling after the deadline; continuing teardown", {
          sessionId: this.id,
          runs: this.runs.size,
          deadlineMs: closeDeadlines.runSettleMs,
        });
      }
      try { await this.core.close(); }
      finally { this.projection.detach(); await this.onClosed(this.id); }
    } finally {
      this.lifecycle = "closed";
    }
  }
}

let commandRegistry: CommandRegistry | undefined;
function sharedCommands(): CommandRegistry {
  commandRegistry ??= createExtensionCommandRegistry();
  return commandRegistry;
}

/** An already-discriminated resume answer. ApprovalResponse has no `kind` field, so the
 *  presence of a valid discriminant is unambiguous. */
function isInterruptAnswer(answer: ApprovalResponse | InterruptAnswer): answer is InterruptAnswer {
  return "kind" in answer && (answer.kind === "approval" || answer.kind === "input");
}
