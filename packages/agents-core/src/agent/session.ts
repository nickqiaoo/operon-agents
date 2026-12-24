import { findAnchoredAssistant, flattenPendingInterrupts, INTERRUPTION_STATE_KEY, parseInterruptionState } from "../conversation/interruption.ts";
import type { InterruptionState, PendingRunInterrupt } from "../conversation/interruption.ts";
import { SandboxKeepalive } from './sandbox-keepalive.ts';
import { EnvironmentNoticeInjector } from "./environment-notice-injector.ts";
import type { InjectionManager } from "../capabilities/injection.ts";
import { recoverOrphanedTurns } from "./lifecycle-recovery.ts";
import { readSessionTails } from "../events/projection.ts";
import type { SessionProjection } from "../events/projection.ts";
import type { Environment } from "../tool/environment.ts";
import type { ChatModel } from "../llm/define-model.ts";
import type { ThinkingLevel } from "../llm/model.ts";
import type { PermissionMode, PermissionPolicy, Responder } from "../permission/types.ts";
import { PermissionManager } from "../permission/manager.ts";
import { STAGED_POLICY_SLOTS } from "../permission/policies.ts";
import type { BackgroundSpawner } from "../tool/background.ts";
import { NullEnvironment } from "../tool/environment-null.ts";
import {
  DEFAULT_ROOT_ENVIRONMENT_NAME,
  EnvironmentTable,
  EnvironmentTableError,
  declarationOf,
  parseEnvironmentDeclaration,
  snapshotDrift,
  snapshotOf,
  unavailableEnvironment,
} from "../tool/environment-table.ts";
import type { EnvironmentDeclaration, EnvironmentMetadata, EnvironmentTableEntryInput, SubagentEnvironmentAccess } from "../tool/environment-table.ts";
import { WorkflowManager } from "./workflow/manager.ts";
import type { WorkflowJournal } from "./workflow/journal.ts";
import type { ContextBreakdown } from "./context-report.ts";
import { joinAddress, ListenerSink, SessionEventPublisher } from "../events/index.ts";
import type { EventSink } from "../events/index.ts";
import { envLogger, noopLogger } from "../logging/index.ts";
import type { Logger } from "../logging/index.ts";
import {
  appendAudit,
  CheckpointingSessionStore,
  DEFAULT_ADDRESS,
  durableStateKey,
  isCheckpointRecord,
  readAudit,
  SESSION_PERMISSION_KEY,
  SESSION_MODEL_KEY,
  SESSION_THINKING_KEY,
  SESSION_ENVIRONMENTS_KEY,
  SESSION_USAGE_KEY,
} from "../store/index.ts";
import type { AgentRecord, AgentRecordBody, SessionStore } from "../store/index.ts";
import type { Usage } from "../protocol/index.ts";
import { addUsage } from "../llm/usage.ts";
import { eventSinkTracingBridge } from "../tracing/index.ts";
import type { TracingProcessor } from "../tracing/index.ts";
import { subscribeTelemetryProjection } from "../telemetry/projection.ts";
import { ConversationContext, readShardTail } from "../conversation/context.ts";
import { readLog } from "../capabilities/capability-state.ts";
import { CapabilityData } from "../capabilities/capability-data.ts";
import { DurableStateWriter } from "./durable-state.ts";
import { SteerBus } from "../conversation/steer.ts";
import type { SteerContent, SteerOptions, SteerOrigin, SteerReceipt } from "../conversation/steer.ts";
import type { Capability, CapabilityDiagnostic, SessionControls } from "../capabilities/capability.ts";
import { SystemPromptContextCache } from "./instruction-context.ts";
import type { ProjectInstructions, SessionPromptContext } from "./instruction-context.ts";
import type { InstructionUpdates } from "../config/schema.ts";
import { PromptSnapshots } from "./prompt-snapshot.ts";
import type { GoalStore } from "../capabilities/goal/goal-store.ts";
import type { PlanMode } from "../capabilities/plan/plan-mode.ts";
import type { TodoStore } from "../capabilities/todo/todo-store.ts";
import type { TaskStore } from "../capabilities/task/task-store.ts";
import type { SkillsService } from "../capabilities/skills/service.ts";
import type { PluginManager } from "../plugins/manager.ts";
import type { McpSessionService } from "../mcp/session-service.ts";
import type { BackgroundManager } from "../capabilities/background/manager.ts";
import { asTaskRegistrar } from "../capabilities/background/registrar.ts";
import type { CompactionService } from "../capabilities/compaction/service.ts";
import type { EnvironmentFactory } from "../tool/environment.ts";
import type { EventPublicationMode } from "../events/index.ts";
import type { TelemetryService } from "../telemetry/service.ts";
import type { PermissionManagerOptions } from "../permission/manager.ts";

/** The session's whole append log, read once at open and memoized (see `Session.open`). */
export type SessionLogReader = () => Promise<readonly AgentRecord[]>;

/** The session's runtime permission state, as stored under `session:permission`. */
export interface PermissionState {
  /** Present only when the mode was set at runtime; see `Session.explicitPermissionMode`. */
  readonly mode?: PermissionMode;
  readonly grants: readonly string[];
}

export async function readSessionInterruption(store: SessionStore): Promise<InterruptionState | null> {
  const raw = await store.getState(INTERRUPTION_STATE_KEY);
  return raw === null ? null : parseInterruptionState(raw);
}

export async function readSessionSettings(store?: SessionStore): Promise<NonNullable<SessionOpenOptions["preloadedSettings"]>> {
  if (!store) return {};
  const [permission, model, thinking] = await Promise.all([
    store.getState(SESSION_PERMISSION_KEY), store.getState(SESSION_MODEL_KEY), store.getState(SESSION_THINKING_KEY),
  ]);
  return {
    permission: (permission ?? undefined) as PermissionState | undefined,
    model: typeof model === "string" ? model : undefined,
    thinking: typeof thinking === "string" ? thinking as ThinkingLevel : undefined,
  };
}

let CLOSE_TIMEOUT_MS = 5_000;
/** store.flush persists data (vs. telemetry), so it gets a longer grace. The run journal
 *  is already settled by settleRun's context.flush() before close — this is only a
 *  best-effort tail sync of whatever the store implementation buffers itself. */
let STORE_FLUSH_TIMEOUT_MS = 15_000;
/** How far the stored usage may lag inside a turn. */
const USAGE_SAVE_MS = 5_000;

/** Test-only (exported via `operon-agents-core/internal`): shrink the close deadlines
 *  so hang-isolation tests don't wait wall-clock seconds. */
export function setSessionCloseTimeoutsForTest(ms: { close?: number; storeFlush?: number }): void {
  if (ms.close !== undefined) CLOSE_TIMEOUT_MS = ms.close;
  if (ms.storeFlush !== undefined) STORE_FLUSH_TIMEOUT_MS = ms.storeFlush;
}


let sessionCounter = 0;

export function newSessionId(): string {
  sessionCounter += 1;
  return `s${Date.now().toString(36)}-${sessionCounter.toString(36)}`;
}

/**
 * What `Session.open` takes besides the scope. Everything with a lifetime — environment, store,
 * events, steer, responder, logger, permission options — is READ FROM THE SCOPE, registered
 * there by whoever opened it (the harness, a runner, a test). `open` only fills the gaps with
 * defaults (`provide`), never overrides what the creator registered.
 */
export interface SessionOpenOptions {
  /** Allow profile prompts to discover AGENTS.md in the frame environment. Disabled for fileless hosts. */
  readonly readProjectInstructions?: ProjectInstructions;
  /** What to do when instructions differ from what this conversation started with. Default `append`. */
  readonly instructionUpdates?: InstructionUpdates;
  readonly capabilities?: readonly Capability[];
  /**
   * This session's id. Defaults to a fresh one.
   *
   * An ARGUMENT, not a service: it has no lifetime to manage, nothing inherits it from a parent
   * scope, and nobody shares it — a capability reads `ctx.sessionId`. It used to be registered on
   * the scope only because `open` took no other parameter, which made the registry double as a
   * parameter list.
   */
  readonly sessionId?: string;
  /** The host's cancel handle. The session's own signal is derived from it, never replaces it. */
  readonly signal?: AbortSignal;
  /**
   * The durable store behind this session (disk / Pg / Redis / memory). Omit for a storeless,
   * in-memory session. `open` wraps it so record-backed events publish on commit and hands
   * THAT wrapper out as `SessionContext.store` — which is what capabilities and the loop write
   * through.
   */
  readonly store?: SessionStore;
  /**
   * The session's log, pre-read by the caller: every shard from its newest checkpoint on
   * (`readSessionTails`), or the whole log. `open` then reads no log itself — the context
   * pre-build folds `main`'s records from THESE, sharing the read AND the `Message` object graph
   * with whatever else the caller seeded from them (e.g. a `SessionProjection`). Without it,
   * `open` reads only `main` from its newest checkpoint. State is read from the store's
   * key/value side either way.
   */
  readonly preloadedLog?: readonly AgentRecord[];
  /** Already resolved by the host under exclusive ownership. While pending is set,
   * settings changes are staged for the host's commit after open listeners succeed. */
  readonly preloadedSettings?: {
    readonly model?: string | ChatModel;
    readonly thinking?: ThinkingLevel;
    readonly permission?: PermissionState;
    pending?: Record<string, unknown>;
  };
  /** Reopened from a store (vs created fresh). Only telemetry cares; the stream cannot tell. */
  readonly resumed?: boolean;

  // ── What the host injects. Passed by value: a session is handed its dependencies, it does
  //    not go looking for them, and what is not passed here it does not have. ──────────────
  /**
   * Where this session's tools execute: an instance, or a factory called once with the session's
   * id and signal. Omitted, the session gets a `NullEnvironment` — no filesystem, and any file
   * tool that slips through fails loudly instead of touching the host disk.
   *
   * The session only OPERATES it. Disposal stays with whoever created it: a sandbox usually
   * outlives any one session, so closing a session must not pull it out from under the others.
   */
  readonly environment?: Environment | EnvironmentFactory;
  /**
   * Name of the root environment (`environment` above) in the session's environment table.
   * Defaults to `"main"`. Only matters when `additionalEnvironments` is given.
   */
  readonly environmentName?: string;
  /**
   * The live instances of this session's other environments, by name. With at least one,
   * environment-scoped tools take an optional `target` naming where a call runs, and the system
   * prompt lists every environment.
   *
   * The first open that brings them DECLARES them: names, descriptions, subagent access and what
   * each machine looked like (OS, shell, cwd) are kept with the session (store-backed sessions).
   * Every later open hands in instances for the declared names only — the declaration does not
   * change with what is handed in, so the prompt and tool schemas (the cached request prefix) stay
   * the same. A declared name this open does not get, or whose factory fails, is UNAVAILABLE:
   * calls to it are refused and the model is told. A name that was never declared fails the open;
   * change the declaration with `Session.updateEnvironments`.
   */
  readonly additionalEnvironments?: readonly SessionEnvironmentInput[];
  /**
   * What a subagent sent to another environment (the Agent tool's `target`) may reach, unless
   * that environment says otherwise. Default `inherit`. Part of the declaration: read only when
   * the declaration is first made.
   */
  readonly subagentEnvironmentAccess?: SubagentEnvironmentAccess;
  readonly sandboxTtlMs?: number;
  readonly events?: EventSink;
  readonly steer?: SteerBus;
  /** Answers permission prompts live (as opposed to the interrupt/resume path). */
  readonly responder?: Responder;
  readonly permissionOptions?: PermissionManagerOptions;
  readonly logger?: Logger;
  readonly tracing?: TracingProcessor;
  /** Product telemetry (docs/telemetry.md). Absent = nothing is counted. */
  readonly telemetry?: TelemetryService;
  readonly eventPublication?: EventPublicationMode;
  /** Spawns background work when no background capability is open. */
  readonly spawner?: BackgroundSpawner;
}

/** One additional environment handed to `Session.open`. */
export interface SessionEnvironmentInput {
  readonly name: string;
  readonly environment: Environment | EnvironmentFactory;
  /** What it is for, shown to the model with its OS / shell / cwd. */
  readonly description?: string;
  /** Workspace identity; give two names the same one when they reach the same workspace. */
  readonly identity?: string;
  /** What a subagent sent here may reach (overrides `subagentEnvironmentAccess`). */
  readonly subagentAccess?: SubagentEnvironmentAccess;
  /** The host's notes on this environment, kept with the declaration and never shown to the model. */
  readonly metadata?: EnvironmentMetadata;
  /**
   * Give back what `environment` acquired (close a connection, return a sandbox to a pool).
   * Called once for each instance this session resolved: when `updateEnvironments` removes it,
   * when the session closes, or when the open or update that resolved it fails.
   */
  readonly release?: (environment: Environment) => void | Promise<void>;
}

/** A change to a session's declared environments (`Session.updateEnvironments`). */
export interface EnvironmentChange {
  readonly add?: readonly SessionEnvironmentInput[];
  readonly remove?: readonly string[];
  /** `null` clears a field. */
  readonly update?: readonly {
    readonly name: string;
    readonly description?: string | null;
    readonly subagentAccess?: SubagentEnvironmentAccess | null;
  }[];
  /** The session-wide default; `null` resets it to `inherit`. */
  readonly subagentAccess?: SubagentEnvironmentAccess | null;
}

/** The current owner and root conversation shard for the next user prompt. */
export interface ConversationHead {
  readonly agentKey: string;
  readonly address: string;
}

export interface BackgroundTaskListOptions {
  readonly activeOnly?: boolean;
  readonly limit?: number;
}

export interface ReadBackgroundTaskOutputOptions {
  readonly maxBytes?: number;
}

export interface ReadBackgroundTaskOutputDeltaOptions {
  readonly cursor?: string;
  readonly maxBytes?: number;
}

export interface CreateGoalInput {
  readonly objective: string;
  readonly completionCriterion?: string;
  readonly budget?: GoalBudgetInput;
}

export interface GoalBudgetInput {
  readonly turns?: number;
  readonly tokens?: number;
  readonly wallClockMs?: number;
}

export interface GoalStatusInput {
  readonly reason?: string;
}

export interface PlanModeOptions {
  readonly createFile?: boolean;
}

/**
 * The session as a run sees it (`RunShared.session`): the part a run may touch. The full
 * `Session` carries every capability convenience; the engine and the spawn tools must not
 * depend on that breadth — everything they are allowed to reach is enumerated here, so a
 * new dependency on session state is an explicit interface change, not a silent grab.
 * Settings exposed as getters (`modelSetting`/`thinkingSetting`) stay lazy on purpose:
 * they take effect per step, never snapshotted at run start.
 */
export interface RunSession {
  readonly logger: Logger;
  /** Session model override; wins over the agent's own model. */
  readonly modelSetting: string | ChatModel | undefined;
  readonly thinkingSetting: ThinkingLevel | undefined;
  /** Compaction service view: reserved headroom plus full-compaction invalidation revision.
   *  PROBE, unlike `Session.compaction` — the loop runs fine without the capability. */
  readonly compactionView: { readonly reservedContextTokens: number; readonly revision: number } | undefined;
  /** A resume journal for one workflow run, bound to this session's store (the workflow
   *  capability's manager, or the session's in-memory fallback) — all the kernel's `Workflow`
   *  tool needs; the manager itself stays behind `session.workflow`. */
  newWorkflowJournal(runId: string, parentToolCallId?: string): WorkflowJournal;
  resolveSystemPromptContext(environment: Environment): Promise<SessionPromptContext>;
  readonly instructionUpdates: InstructionUpdates;
  /** What the requests of each conversation start with. */
  readonly promptSnapshots: PromptSnapshots;
  /** The environment status note `address` has not seen yet (multi-environment sessions). */
  takeEnvironmentNotice?(address: string): string | undefined;
  recordContextBreakdown(breakdown: ContextBreakdown): void;
  flushEvents(): Promise<void>;
  setLiveContext(address: string, ctx: ConversationContext): void;
  setConversationHead(head: ConversationHead): void;
  /** Register a forked frame's inbox; the returned function unregisters it. */
  registerFrameBus(address: string, bus: SteerBus): () => void;
  /** Whether a subagent is at work on the conversation at `address`, or queued to be. */
  isAgentRunning(address: string): boolean;
  steerTo(address: string, content: SteerContent, origin: SteerOrigin, options?: SteerOptions): SteerReceipt | undefined;
  /**
   * Rebuild a frame's conversation from its shard to resume it — read from the shard's newest
   * checkpoint, never its head — and restore the frame's own capability state (its todo list)
   * from what is stored for its address. Requires a store.
   */
  openFrameContext(address: string): Promise<ConversationContext>;
  /** The id of the turn about to start at `address`, numbered across the session's whole life. */
  nextTurnId(address: string): string;
  /** Add one root-agent turn's usage to the session's running total and return the new total. */
  addSessionUsage(usage: Usage): Usage;
  /** Persist that total now, at the end of a turn. */
  saveSessionUsage(): void;
  /** Persist the session's runtime permission state after a grant was applied in memory. */
  persistPermissionState(): void;
  /** Only the root frame commits the tree of suspended calls. */
  persistInterruption(state: InterruptionState | null): Promise<void>;
}

/**
 * Service access on a session has two tiers, one rule each:
 *  - PROBE — `session.service("x")` returns `undefined` when that capability is not open
 *    (the capability is not open). Use it to feature-test.
 *  - REQUIRE — `session.requireService("x")` and the convenience wrappers (`createCronTask()`,
 *    `compact()`, `listSkills()`, …) assume the service and throw `ServiceUnavailableError`
 *    when it is missing.
 * The only exceptions are list views documented as degrading to empty when the capability
 * is off (`listWorkflows`, `listSubagents`, `listMcpServers`) — views over durable state
 * that stay meaningful on a session opened without the capability.
 *
 * The session OWNS what its capabilities opened: `close()` runs every `closeSession` in reverse
 * open order, each under a deadline.
 */
export class Session implements RunSession {
  readonly id: string;
  /** What each open capability published, by capability name. See `service()`. */
  private readonly services = new Map<string, unknown>();
  /** The host's spawner, used when no background capability is open. */
  private readonly injectedSpawner: BackgroundSpawner | undefined;
  /** Open capabilities in registration order — closed in reverse. */
  private openedForClose: readonly Capability[] = [];
  /** The root environment — where tools run unless a call names another `target`. */
  readonly environment: Environment;
  private environmentTable: EnvironmentTable;
  private readonly environmentNotice = new EnvironmentNoticeInjector();
  private readonly sandboxTtlMs: number;
  readonly store?: SessionStore;
  readonly events: EventSink;
  private readonly eventPublisher: SessionEventPublisher;
  readonly responder?: Responder;
  private readonly permissionOptions: PermissionManagerOptions | undefined;
  private readonly resumed: boolean | undefined;
  readonly steer: SteerBus;
  readonly signal: AbortSignal;
  /** Upstream of `signal`. Fires only via `abort()`; a host signal aborts independently. */
  private readonly ownController: AbortController;
  readonly logger: Logger;
  private readonly tracing?: TracingProcessor;
  private readonly unsubscribeTracing?: () => void;
  private readonly unsubscribeTelemetry?: () => void;

  private readonly allCapabilities: readonly Capability[];
  // Runtime prompt data is live-Session state, not Agent state: environment identity + cwd isolate
  // root/subagent/worktree frames, and the date stays fixed for the Session's lifetime.
  private readonly systemPromptContexts: SystemPromptContextCache;
  readonly promptSnapshots: PromptSnapshots;
  readonly instructionUpdates: InstructionUpdates;
  // Live in-memory conversation context per address, kept across turns so a long-lived session
  // appends instead of replaying the whole log each turn. Invalidated when the log is rewritten.
  private readonly liveContexts = new Map<string, ConversationContext>();
  /** Inboxes of frames currently running under this session, keyed by journal address. */
  private readonly frameBuses = new Map<string, SteerBus>();
  // Rebuildable cache of the leaf reached by following durable `agent.handoff` records from
  // `main`. Storeless sessions keep the same state here for their in-memory lifetime.
  private activeConversationHead: ConversationHead | undefined;
  private modelOverride?: string | ChatModel;
  /** Caller-supplied one-shot log for open (see SessionOpenOptions.preloadedLog); cleared after
   *  provisionCapabilities so the array itself is not pinned for the session's lifetime. */
  private preloadedLog?: readonly AgentRecord[];
  private readonly openingSettings?: SessionOpenOptions["preloadedSettings"];
  private thinkingOverride?: ThinkingLevel;
  private provisionedCapabilities: readonly Capability[] = [];
  private isOpen = false;
  /** False once `close()` has started. What the scope's `state` used to answer. */
  get open(): boolean {
    return this.isOpen;
  }
  /** The one close in flight (or finished): every `close()` call returns THIS promise. */
  private closing: Promise<void> | undefined;
  private runChain: Promise<void> = Promise.resolve();
  private readonly pendingDiagnostics: CapabilityDiagnostic[] = [];
  // Most-recent context-window breakdown, stamped by the Runner at each turn boundary and from
  // each step's final request. Undefined until the first turn assembles a request.
  private lastContextBreakdown?: ContextBreakdown;
  /** Built at the end of `open`, once every capability's policies are in. */
  private permissionManager?: PermissionManager;
  /** The mode set at RUNTIME (`setPermissionMode`, or restored from one) — what is persisted.
   *  A mode that only came from the host's options is not session state: reopening with
   *  different options must still take effect. */
  private explicitPermissionMode: PermissionMode | undefined;
  /** The root agent's usage across the session's whole life, stored as `session:usage`. */
  private totalUsage: Usage | undefined;
  /** Beneath the publisher: stamps checkpoints, and folds each shard's lifecycle for them. */
  private readonly checkpointing: CheckpointingSessionStore | undefined;
  /** Writes capability and session current state to the store's key/value side. */
  private readonly durable: DurableStateWriter;
  /** Each stateful capability's `durableState`, by name — registered when it is restored. */
  private readonly durableOwners = new Map<string, NonNullable<Capability["durableState"]>>();

  private constructor(
    id: string,
    signal: AbortSignal,
    ownController: AbortController,
    publisher: SessionEventPublisher,
    checkpointing: CheckpointingSessionStore | undefined,
    environments: EnvironmentTable,
    opts: SessionOpenOptions,
  ) {
    this.id = id;
    this.signal = signal;
    this.ownController = ownController;
    this.systemPromptContexts = new SystemPromptContextCache(new Date(), opts.readProjectInstructions);
    this.instructionUpdates = opts.instructionUpdates ?? "append";
    this.environmentTable = environments;
    this.environment = environments.root.environment;
    this.sandboxTtlMs = opts.sandboxTtlMs ?? 600_000;
    this.sandboxKeepalives = this.createKeepalives(environments);
    this.eventPublisher = publisher;
    // The publishing wrapper around the host's store: record-backed events surface on `events` when
    // the append commits, so everything in the session writes through THIS store. Beneath it, the
    // checkpointing wrapper, so every history checkpoint carries the shard's lifecycle — it sees
    // the lifecycle records the publisher journals, too.
    this.store = this.eventPublisher.store;
    this.promptSnapshots = new PromptSnapshots(this.store);
    this.checkpointing = checkpointing;
    this.events = this.eventPublisher;
    this.tracing = opts.tracing;
    this.unsubscribeTracing = this.tracing === undefined ? undefined : eventSinkTracingBridge(this.events, this.tracing);
    // Product telemetry rides the same stream. One subscription per session; the projection
    // tells sub-agents apart by address. `resumed` is the one fact the stream cannot tell.
    const telemetry = opts.telemetry;
    this.unsubscribeTelemetry =
      telemetry === undefined
        ? undefined
        : subscribeTelemetryProjection(this.events, telemetry.withContext({ session_id: id }), { resumed: opts.resumed === true });
    this.responder = opts.responder;
    this.injectedSpawner = opts.spawner;
    this.permissionOptions = opts.permissionOptions;
    this.resumed = opts.resumed;
    this.steer = opts.steer ?? new SteerBus();
    // Every enqueue — user steer/follow-up, cron fire, background settle, a managed delivery —
    // is journaled as a `steer.queued` record and surfaces on the event stream. The write is
    // handed back so the producer's receipt can settle on durability; clients render a pending
    // queue from the events and match `origin.steerId` on the consuming `message.appended` to
    // know when the model actually saw it. `steer.queued` is a persisted lifecycle event, so
    // this one emit is both the record and the broadcast.
    this.steer.setEnqueueListener((item) =>
      this.events.emit({
        type: "steer.queued",
        steerId: item.id,
        channel: item.channel,
        origin: item.origin,
        message: item.message,
        address: "main",
        sessionId: id,
      }));
    this.steer.setDiscardListener((item, reason) => {
      void this.events.emit({ type: "steer.discarded", steerId: item.id, reason, address: "main", sessionId: id });
    });
    // Env fallback (`AGENTS_LOG`) is resolved here so every entry point — direct `Session.open`,
    // the Runner's ephemeral session, or the harness — honors it from one place. The harness
    // normally passes its logger in; a session opened directly has nothing else to fall back on.
    this.logger = opts.logger ?? envLogger() ?? noopLogger;
    this.durable = new DurableStateWriter(this.store, this.logger);
    this.allCapabilities = opts.capabilities ?? [];
    this.preloadedLog = opts.preloadedLog;
    this.openingSettings = opts.preloadedSettings;
  }

  private lifecycleRecovered = false;
  private openingFrames?: SessionProjection;
  // undefined means the next operation must consult the store. null is a known
  // absence of a pause, including a newly created session.
  private interruption?: InterruptionState | null;
  private ownsExecutionBetweenRuns = false;
  /** The number of the last turn handed out at each address — see `nextTurnId`. */
  private readonly turnNumbers = new Map<string, number>();

  /**
   * The id of the turn about to start at `address`: `<session>-t<n>`, where `n` counts every turn
   * that address has had since the session was created, across runs and across reopens.
   *
   * Nothing is stored for it. Each turn already journals a `turn.started`, the log's lifecycle is
   * folded per address when a shard is restored, and a checkpoint carries the count of the turns
   * behind it — so the count is there to read. What is kept here only covers a turn whose record
   * has not reached the log yet.
   */
  nextTurnId(address: string): string {
    const number = Math.max(this.turnNumbers.get(address) ?? 0, this.checkpointing?.turnsStarted(address) ?? 0) + 1;
    this.turnNumbers.set(address, number);
    return `${this.id}-t${number}`;
  }

  /** @internal The harness owns this session from assembly through execution.
   * Keep the live checkpoint frames, never the log. A plain Session.open (even
   * with preloaded history) does not establish exclusive ownership. */
  seedExecution(rootAgentKey: string, records: readonly AgentRecord[], interruption: InterruptionState | null): void {
    this.ownsExecutionBetweenRuns = true;
    this.interruption = interruption;
    if (interruption !== null) return;
    this.openingFrames = this.checkpointing?.restoreFrames(records);
    // Leave real transfers to the runner's edge and acceptance checks.
    if (!records.some(r => r.type === "agent.handoff" && (r.address ?? DEFAULT_ADDRESS) === DEFAULT_ADDRESS)) {
      this.setConversationHead({ agentKey: rootAgentKey, address: DEFAULT_ADDRESS });
    }
  }

  /**
   * Reconcile a cold session before its first run. The caller MUST hold this session's
   * run lock and exclusive execution ownership (a distributed lease for shared stores).
   * Opening/observing a session alone never proves that the previous executor is dead.
   */
  async recoverLifecycle(): Promise<void> {
    if (this.lifecycleRecovered) return;
    if (this.store !== undefined) {
      const source = this.openingFrames ?? await readSessionTails(this.store);
      this.openingFrames = undefined;
      if (Array.isArray(source)) this.checkpointing?.restoreFrames(source);
      await recoverOrphanedTurns(this.id, this.store, source, this.interrupted);
      await this.flushEvents();
    }
    this.lifecycleRecovered = true;
  }

  /**
   * Open a session. Everything it depends on arrives in `opts`; `open` fills in the defaults for
   * whatever is missing, builds the session's own objects (signal, event publisher, log reader,
   * controls), opens every capability in order, then builds the permission manager.
   */
  static async open(opts: SessionOpenOptions = {}): Promise<Session> {
    const id = opts.sessionId ?? newSessionId();
    // The session owns a cancel handle of its own, downstream of whatever the host passed in:
    // `session.abort()` stops the session without taking the host's signal away from it, and a
    // host abort still propagates. `AbortSignal.any` owns the listener lifetime for us.
    const ownController = new AbortController();
    const signal = opts.signal === undefined ? ownController.signal : AbortSignal.any([opts.signal, ownController.signal]);
    // Resolved here rather than in the constructor because a factory is async and needs the id.
    const resolveEnvironment = async (binding: Environment | EnvironmentFactory): Promise<Environment> =>
      typeof binding === "function" ? await binding({ sessionId: id, signal }) : binding;
    const environment = opts.environment === undefined ? new NullEnvironment() : await resolveEnvironment(opts.environment);
    const resolved = await resolveEnvironmentTable(opts, environment, resolveEnvironment);
    try {
      return await Session.openResolved(id, signal, ownController, opts, resolved);
    } catch (error) {
      await releaseAll(resolved.releases);
      throw error;
    }
  }

  private static async openResolved(
    id: string,
    signal: AbortSignal,
    ownController: AbortController,
    opts: SessionOpenOptions,
    resolved: ResolvedEnvironments,
  ): Promise<Session> {
    const environments = resolved.table;
    // The publisher is the session's OWN object — one producer, one consumer, both inside this
    // class — so it is built here and held as a field.
    const checkpointing = opts.store === undefined ? undefined : new CheckpointingSessionStore(opts.store, id);
    const publisher = new SessionEventPublisher(id, opts.events ?? new ListenerSink(), checkpointing, opts.eventPublication ?? "immediate");
    const session = new Session(id, signal, ownController, publisher, checkpointing, environments, opts);
    for (const [name, release] of resolved.releases) session.environmentReleases.set(name, release);
    if (resolved.notice !== undefined) session.setEnvironmentNotice(resolved.notice);
    for (const warning of resolved.warnings) {
      session.pendingDiagnostics.push({ capability: "environments", phase: "start", level: "warn", message: warning });
    }
    await session.openCapabilities();
    // Written only once the open has succeeded, so a session that never opened leaves nothing.
    if (resolved.declare !== undefined && opts.store !== undefined) {
      if (opts.preloadedSettings?.pending) opts.preloadedSettings.pending[SESSION_ENVIRONMENTS_KEY] = resolved.declare;
      else await opts.store.putState(SESSION_ENVIRONMENTS_KEY, resolved.declare);
    }
    return session;
  }

  /**
   * One renewer per backing sandbox of `table`: two names on one machine share it, and an
   * environment that is not connected has nothing to renew. The root keeps the message it always
   * had; another environment's failure names that environment.
   */
  private createKeepalives(table: EnvironmentTable): SandboxKeepalive[] {
    const seenSandboxes = new Set<string>();
    const out: SandboxKeepalive[] = [];
    for (const entry of table.entries) {
      if (!entry.available) continue;
      let sandboxId: string;
      try {
        sandboxId = entry.environment.sandbox.id;
      } catch {
        sandboxId = `environment:${entry.name}`;
      }
      if (seenSandboxes.has(sandboxId)) continue;
      seenSandboxes.add(sandboxId);
      const isRoot = entry.name === table.rootName;
      out.push(new SandboxKeepalive(entry.environment.sandbox, this.sandboxTtlMs,
        () => this.turnActive || (this.background?.list().some(task => task.kind === 'process' || task.kind === 'code') ?? false),
        error => {
          const message = isRoot ? `sandbox renewal failed: ${messageOf(error)}` : `sandbox renewal failed for environment "${entry.name}": ${messageOf(error)}`;
          this.pendingDiagnostics.push({ capability: 'sandbox', phase: 'start', level: 'warn', message });
          this.logger.log('warn', message);
        }));
    }
    return out;
  }

  // ── Environments ──────────────────────────────────────────────────────────────────────

  /** Every named environment of this session, root first. A table of one in the usual case. */
  get environments(): EnvironmentTable {
    return this.environmentTable;
  }

  /** @internal Add the session-owned injectors to each run's manager. */
  registerSessionInjectors(manager: InjectionManager): void {
    manager.register(this.environmentNotice);
  }

  /** Queue a status note for every frame's next turn boundary (replaces any undelivered one). */
  setEnvironmentNotice(text: string): void {
    this.environmentNotice.publish(text);
  }

  /**
   * The environment status note `address` has not seen yet, marking it seen — or undefined.
   * Read at each turn boundary: availability and drift reach the model this way, never by
   * changing the system prompt, so the cached prefix holds.
   */
  takeEnvironmentNotice(address: string): string | undefined {
    return this.environmentNotice.take(address);
  }

  /**
   * Change what environments this session HAS — the one deliberate way to: reopening with a
   * different set of instances never changes the declaration. Call it between runs: during a
   * run it is refused (a tool awaiting it would otherwise wait on its own run). The tool `target` options and the prompt's
   * environment list change with it, so the next request starts a new cached prefix; every frame
   * is told what changed at its next turn boundary.
   *
   * Refused (nothing changes) for: the root environment, an unknown name, a name already taken,
   * or removing an environment a background process is still running on.
   */
  async updateEnvironments(change: EnvironmentChange): Promise<void> {
    if (this.turnActive) throw new EnvironmentTableError("cannot change environments while a run is in progress; change them between runs");
    await this.withRunLock(async () => {
      const current = this.environmentTable;
      const remove = new Set(change.remove ?? []);
      for (const name of remove) {
        if (name === current.rootName) throw new EnvironmentTableError(`cannot remove the root environment "${name}"`);
        if (!current.has(name)) throw new EnvironmentTableError(`cannot remove "${name}": the session has no such environment`);
        const entry = current.get(name)!;
        if (entry.available && this.background?.hasLiveProcessOn?.(entry.environment) === true) {
          throw new EnvironmentTableError(`cannot remove "${name}": a background process is still running there; stop it first`);
        }
      }
      const updates = new Map((change.update ?? []).map((u) => [u.name, u]));
      for (const name of updates.keys()) {
        if (!current.has(name) || remove.has(name)) throw new EnvironmentTableError(`cannot update "${name}": the session has no such environment`);
      }
      for (const input of change.add ?? []) {
        if (current.has(input.name) && !remove.has(input.name)) throw new EnvironmentTableError(`environment name "${input.name}" is already declared; update or remove it instead`);
      }
      const added: EnvironmentTableEntryInput[] = [];
      const addedReleases = new Map<string, EnvironmentRelease>();
      try {
        for (const input of change.add ?? []) {
          const environment = typeof input.environment === "function" ? await input.environment({ sessionId: this.id, signal: this.signal }) : input.environment;
          if (input.release !== undefined) addedReleases.set(input.name, releaseOnce(input.release, environment));
          added.push(tableInputOf(input, environment));
        }
        await this.swapEnvironments(current, change, remove, updates, added);
      } catch (error) {
        await releaseAll(addedReleases);
        throw error;
      }
      const removed = new Map<string, EnvironmentRelease>();
      for (const name of remove) {
        const release = this.environmentReleases.get(name);
        if (release === undefined) continue;
        removed.set(name, release);
        this.environmentReleases.delete(name);
      }
      for (const [name, release] of addedReleases) this.environmentReleases.set(name, release);
      await this.releaseEnvironments(removed);
    });
  }

  /** Build and install the table `change` describes, persist its declaration and tell the frames. */
  private async swapEnvironments(
    current: EnvironmentTable,
    change: EnvironmentChange,
    remove: ReadonlySet<string>,
    updates: ReadonlyMap<string, NonNullable<EnvironmentChange["update"]>[number]>,
    added: readonly EnvironmentTableEntryInput[],
  ): Promise<void> {
    const kept: EnvironmentTableEntryInput[] = [];
    for (const entry of current.entries) {
      if (remove.has(entry.name)) continue;
      const update = updates.get(entry.name);
      const description = update && "description" in update ? update.description ?? undefined : entry.description;
      const subagentAccess = update && "subagentAccess" in update ? update.subagentAccess ?? undefined : entry.subagentAccess;
      kept.push({
        name: entry.name,
        environment: entry.environment,
        available: entry.available,
        identity: entry.identity,
        snapshot: entry.snapshot,
        ...(description !== undefined ? { description } : {}),
        ...(subagentAccess !== undefined ? { subagentAccess } : {}),
        ...(entry.metadata !== undefined ? { metadata: entry.metadata } : {}),
      });
    }
    const [root, ...rest] = kept;
    const table = new EnvironmentTable(root!, [...rest, ...added], {
      subagentAccess: "subagentAccess" in change ? change.subagentAccess ?? "inherit" : current.subagentAccess,
    });
    // Persisted before it is installed: a store that refuses the write leaves the session as it was.
    if (this.store !== undefined) await this.store.putState(SESSION_ENVIRONMENTS_KEY, declarationOf(table));

    for (const keepalive of this.sandboxKeepalives) keepalive.close();
    this.environmentTable = table;
    this.sandboxKeepalives = this.createKeepalives(table);
    this.background?.setEnvironments?.(table.entries.filter((e) => e.available).map((e) => e.environment));

    const lines: string[] = [];
    for (const input of added) lines.push(`- added \`${input.name}\`${input.description !== undefined ? `: ${input.description}` : ""}`);
    for (const name of remove) lines.push(`- removed \`${name}\`: calls to it will fail`);
    for (const name of updates.keys()) lines.push(`- updated \`${name}\``);
    if ("subagentAccess" in change) lines.push(`- subagents sent to another environment now ${table.subagentAccess === "home-only" ? "reach only that environment" : "reach what their parent can"}`);
    if (lines.length > 0) {
      this.setEnvironmentNotice(["The session's environments changed. The Environments section and every `target` option now reflect this:", ...lines].join("\n"));
    }
  }

  /** Give back the environments in `releases`; a failure is a diagnostic, never a throw. */
  private async releaseEnvironments(releases: ReadonlyMap<string, EnvironmentRelease>): Promise<void> {
    for (const [name, release] of releases) {
      try {
        await release();
      } catch (error) {
        const message = `environment "${name}" could not be released: ${messageOf(error)}`;
        this.pendingDiagnostics.push({ capability: "environments", phase: "stop", level: "warn", message });
        this.logger.log("warn", message);
      }
    }
  }

  /**
   * Build every capability's declared services and register them.
   *
   * Each capability is handed its own view of the session: the shared objects plus a
   * `state` / `records` / `record` partitioned by its name. The per-RUN pair is `start`/`stop`,
   * which the assembler drives.
   */
  private async openCapabilities(): Promise<void> {
    // History reads `main` from its newest checkpoint on — the history after it is
    // self-contained, so nothing before it is needed. A caller-preloaded log already holds those
    // records; only the WHOLE log stays lazy, for a capability that asks for it
    // (`SessionContext.logRecords`). State is not in the log at all: each owner reads its current
    // value from the store's key/value side.
    const preloaded = this.preloadedLog;
    this.preloadedLog = undefined;
    const mainRecords = preloaded !== undefined
      ? preloaded.filter((record) => (record.address ?? DEFAULT_ADDRESS) === DEFAULT_ADDRESS)
      : this.store !== undefined
        ? await this.readShardForRestore(DEFAULT_ADDRESS)
        : [];
    this.checkpointing?.restoreFrame(DEFAULT_ADDRESS, mainRecords);
    let log: readonly AgentRecord[] | undefined;
    const logRecords: SessionLogReader = async () => {
      if (log === undefined) log = await readLog(this.store);
      return log;
    };
    const data = new CapabilityData({
      ...(this.store !== undefined ? { store: this.store } : {}),
      readAudit: async () => (this.store !== undefined ? readAudit(this.store) : []),
      append: (body) => this.appendAuditRecord(body),
    });
    // Extensions open before the task manager. Advertise its policy without handing out
    // a service whose openSession has not run yet.
    const background = this.allCapabilities.find(cap => cap.name === "background")?.service;
    const shared = {
      sessionId: this.id,
      canRunLocalTasks: asTaskRegistrar(background) !== undefined,
      resumed: this.resumed ?? (mainRecords.length > 0),
      permissionMode: () => this.permissionManager?.mode ?? this.permissionOptions?.mode ?? "manual",
      environment: this.environment,
      environments: this.environments,
      events: this.events,
      signal: this.signal,
      steer: this.steer,
      getInbox: (address: string) => this.getInbox(address),
      controls: this.controls(),
      logRecords,
      ...(this.store !== undefined ? { store: this.store } : {}),
      ...(this.logger !== undefined ? { logger: this.logger } : {}),
    };
    const getCapabilityData = (owner: string) => ({
      state: data.createState(owner), records: data.createRecordReader(owner), record: data.createRecordWriter(owner),
    });
    const opened: Capability[] = [];
    const seen = new Set<string>();
    let opening: string | undefined;
    try {
      for (const cap of this.allCapabilities) {
        opening = cap.name;
        if (seen.has(cap.name)) throw new Error("duplicate capability name: " + cap.name);
        seen.add(cap.name);
        await this.restoreOwner(cap, DEFAULT_ADDRESS);
        await cap.openSession?.({
          ...shared, ...getCapabilityData(cap.name), getCapabilityData, background: this.background,
          persistState: (address = DEFAULT_ADDRESS) => this.persistOwnerState(cap.name, address),
        });
        opened.push(cap);
        if (cap.service !== undefined) this.services.set(cap.name, cap.service);
      }
    } catch (error) {
      await this.closeOpened(opened);
      this.logger.log("error", `capability "${opening}" openSession failed`, { capability: opening, phase: "start", error: messageOf(error) });
      throw error;
    }
    this.provisionedCapabilities = opened;
    this.openedForClose = opened;
    const [usage, settings] = await Promise.all([
      this.store?.getState(SESSION_USAGE_KEY),
      this.openingSettings ?? readSessionSettings(this.store),
    ]);
    if (usage != null) this.totalUsage = usage as Usage;
    this.modelOverride = settings.model;
    this.thinkingOverride = settings.thinking;
    this.buildPermissionManager(opened, settings.permission);
    // A session opened without the workflow capability still needs ONE manager per session (the
    // resume journals of every workflow run in the session must land in the same store).
    if (!this.services.has("workflow")) this.services.set("workflow", new WorkflowManager(this.store));
    // Seed the main live context from the same records, so the first run appends to it
    // instead of reading the shard a second time.
    if (this.store !== undefined && this.liveContext(DEFAULT_ADDRESS) === undefined) {
      const context = new ConversationContext({
        store: this.store,
        address: DEFAULT_ADDRESS,
      });
      context.loadFromRecords(mainRecords);
      this.setLiveContext(DEFAULT_ADDRESS, context);
    }
    this.isOpen = true;
  }

  /**
   * A shard's records from its newest checkpoint on. A checkpoint written without the shard's
   * lifecycle (by a context outside any session) can restore history but not the open turn, so
   * in that case the whole shard is read and the lifecycle is folded from its head.
   */
  private async readShardForRestore(address: string): Promise<AgentRecord[]> {
    const store = this.store!;
    const tail = await readShardTail(store, address);
    const head = tail[0];
    // Complete = it carries the shard's lifecycle (`#frame`).
    if (head === undefined || !isCheckpointRecord(head) || head.checkpoint?.["#frame"] !== undefined) return tail;
    return this.readWholeShard(address);
  }

  private async readWholeShard(address: string): Promise<AgentRecord[]> {
    const all: AgentRecord[] = [];
    for await (const record of this.store!.readRecords({ address })) all.push(record);
    return all;
  }

  /**
   * Restore `cap`'s state for `address` from the value stored for it. Any write of that value
   * still in flight lands first, so the read is never older than what this process last wrote.
   */
  private async restoreOwner(cap: Capability, address: string): Promise<void> {
    const durable = cap.durableState;
    if (durable === undefined) return;
    this.durableOwners.set(cap.name, durable);
    if (this.store === undefined) {
      durable.restore(address, undefined);
      return;
    }
    const key = durableStateKey(cap.name, address);
    await this.durable.settled(key);
    durable.restore(address, (await this.store.getState(key)) ?? undefined);
  }

  /** `SessionContext.persistState` for capability `owner`. */
  private persistOwnerState(owner: string, address: string): Promise<void> {
    const durable = this.durableOwners.get(owner);
    if (durable === undefined) return Promise.resolve();
    return this.durable.write(durableStateKey(owner, address), () => durable.snapshot(address));
  }

  /** The session's runtime permission state as persisted: the runtime mode, and its grants. */
  private permissionState(): PermissionState {
    return {
      ...(this.explicitPermissionMode !== undefined ? { mode: this.explicitPermissionMode } : {}),
      grants: this.permissionManager?.sessionGrants ?? [],
    };
  }

  addSessionUsage(usage: Usage): Usage {
    const total = (this.totalUsage = this.totalUsage === undefined ? usage : addUsage(this.totalUsage, usage));
    // Once per model step. The turn's end saves it for good; a crash inside a turn loses seconds.
    this.durable.writeWithin(USAGE_SAVE_MS, SESSION_USAGE_KEY, () => this.totalUsage);
    return total;
  }

  saveSessionUsage(): void {
    if (this.totalUsage !== undefined) void this.durable.write(SESSION_USAGE_KEY, () => this.totalUsage).catch(() => undefined);
  }

  /** The root agent's token usage across the session's whole life — every run, every reopen.
   *  Subagents' turns are not in it (each is audited in its own shard). */
  get usage(): Usage | undefined {
    return this.totalUsage;
  }

  /** @internal An uncertain write followed by a failed read leaves the outcome
   * unknown. Only a confirmed false is safe for automatic wake-ups. */
  get interrupted(): boolean | undefined {
    return this.interruption === undefined ? undefined : this.interruption !== null;
  }

  /** @internal Check under the run lock, including runs queued behind a pause.
   * Another process may have run a standalone session since. Even a pause it
   * cannot decode must prevent a fresh prompt from overwriting the turn. */
  async checkInterruption(): Promise<boolean> {
    if (this.interruption !== undefined) return this.interruption !== null;
    if (this.ownsExecutionBetweenRuns) return (await this.loadInterruption()) !== null;
    if (this.store && await this.store.getState(INTERRUPTION_STATE_KEY) !== null) return true;
    if (this.turnActive) this.interruption = null;
    return false;
  }

  private async loadInterruption(): Promise<InterruptionState | null> {
    if (this.interruption !== undefined) return this.interruption;
    if (!this.store) return null;
    const state = await readSessionInterruption(this.store);
    // An observer can finish a retry after another caller has already recovered
    // the state and committed a newer revision under the lock.
    if (!this.ownsExecutionBetweenRuns) return state;
    if (this.interruption === undefined) this.interruption = state;
    return this.interruption;
  }

  /** @internal Never expose the authoritative continuation to a caller or tool. */
  async currentInterruption(): Promise<InterruptionState | null> {
    const state = await this.loadInterruption();
    return state && structuredClone(state);
  }

  /** @internal Copy only the public fields when listing pending inputs. */
  async pendingInterruptions(): Promise<readonly PendingRunInterrupt[]> {
    const state = await this.loadInterruption();
    return state ? structuredClone(flattenPendingInterrupts(state)) : [];
  }

  /** @internal Serialized by the run lock. A failed write can have committed
   * before the connection dropped, so neither the old nor new value is safe. */
  async persistInterruption(state: InterruptionState | null): Promise<void> {
    if (!this.store) throw new Error("Cannot persist an interruption without a session store.");
    const snapshot = state && structuredClone(state);
    try {
      if (snapshot === null) await this.store.deleteState(INTERRUPTION_STATE_KEY);
      else await this.store.putState(INTERRUPTION_STATE_KEY, snapshot);
      this.interruption = snapshot;
    } catch (error) {
      this.interruption = await readSessionInterruption(this.store).catch(() => undefined);
      throw error;
    }
  }

  /** @internal A later pause or a committed delete has already superseded
   * the resuming revision. An unknown outcome must be reloaded before retry. */
  async markInterruptionRecovery(): Promise<void> {
    const state = this.interruption;
    if (state?.phase !== "resuming") return;
    await this.persistInterruption({
      ...state, phase: "recovery_required", revision: state.revision + 1, updatedAt: Date.now(),
    });
  }

  /** Pair all unfinished calls before removing the continuation. Replaying after a
   * partial write preserves siblings that already produced their own results. */
  async cancelInterruption(): Promise<void> {
    await this.withRunLock(async () => {
      const pause = await this.loadInterruption();
      if (!pause) return;
      for (const frame of Object.values(pause.frames)) {
        const { address, turnId } = frame;
        const context = await this.openFrameContext(address);
        const assistant = findAnchoredAssistant(context.messages, frame.anchor);
        const completed = new Set<string>();
        for (const message of context.messages.slice(context.messages.lastIndexOf(assistant) + 1)) {
          if (message.role === "assistant") break;
          if (message.role === "toolResult") completed.add(message.toolCallId);
        }
        for (const call of assistant.content) {
          if (call.type !== "toolCall" || completed.has(call.id)) continue;
          context.appendMessage({
            role: "toolResult", toolCallId: call.id, toolName: call.name,
            content: [{ type: "text", text: "Tool execution cancelled." }], isError: true, timestamp: Date.now(),
          });
        }
        await context.flush();
        this.setLiveContext(address, context);
        await this.events.emit({ type: "turn.ended", sessionId: this.id, address, turnId, reason: "cancelled" });
        await this.events.emit({ type: "agent.ended", sessionId: this.id, address, agent: frame.agent.name });
      }
      await this.flushEvents();
      await this.persistInterruption(null);
    });
  }

  async openFrameContext(address: string): Promise<ConversationContext> {
    if (this.store === undefined) throw new Error("Session has no store; a frame can only be replayed from a durable log.");
    return this.frameContextFrom(address, await this.readShardForRestore(address));
  }

  /** @internal `openFrameContext` over records the caller already read (the shard from a
   *  checkpoint on, or whole). */
  async frameContextFrom(address: string, records: readonly AgentRecord[]): Promise<ConversationContext> {
    if (this.store === undefined) throw new Error("Session has no store; a frame can only be replayed from a durable log.");
    const context = new ConversationContext({ store: this.store, address });
    context.loadFromRecords(records);
    this.checkpointing?.restoreFrame(address, records);
    // `main`'s owners were restored at open and have been live since. Any other address's frame
    // state (a subagent's todo list) is restored here, from what is stored for that address.
    if (address !== DEFAULT_ADDRESS) {
      for (const cap of this.provisionedCapabilities) {
        try {
          await this.restoreOwner(cap, address);
        } catch (error) {
          this.logger.log("warn", `capability "${cap.name}" durableState.restore failed for ${address}`, { capability: cap.name, error: messageOf(error) });
        }
      }
    }
    return context;
  }

  /** Write a capability's record to the audit shard (about `main`). Best effort: a failure is
   *  logged, and `records()` still sees the write, from memory. */
  private appendAuditRecord(body: AgentRecordBody): void {
    if (this.store === undefined) return;
    appendAudit(this.store, body, DEFAULT_ADDRESS).catch((error: unknown) => {
      this.logger.log("warn", "capability record failed to persist", { error: messageOf(error) });
    });
  }


  /** Close capabilities in reverse open order, each fault-isolated: used to undo a failed open. */
  private async closeOpened(opened: readonly Capability[]): Promise<void> {
    for (const cap of [...opened].reverse()) {
      if (cap.closeSession === undefined) continue;
      try {
        await withTimeout(Promise.resolve(cap.closeSession()), CLOSE_TIMEOUT_MS);
      } catch (error) {
        this.logger.log("warn", `capability "${cap.name}" closeSession failed while undoing a failed open`, {
          capability: cap.name,
          phase: "stop",
          error: messageOf(error),
        });
      }
    }
  }

  /**
   * Construct the session-lived PermissionManager: capability policy slots are collected from
   * the opened capabilities' static `policies` (session-tier fault isolation: a capability whose
   * provision failed contributes nothing; a per-run `start()` failure does NOT retract its
   * policies — they are pure evaluators over session-lived state). Then the runtime permission
   * state stored for the session (`session:permission`) is applied over the host's options.
   */
  private buildPermissionManager(opened: readonly Capability[], saved: PermissionState | undefined): void {
    const overrides = new Map<string, PermissionPolicy>();
    for (const capability of opened) {
      for (const policy of capability.policies ?? []) {
        if (!STAGED_POLICY_SLOTS.has(policy.name)) {
          this.pendingDiagnostics.push({
            capability: capability.name,
            phase: "register",
            level: "warn",
            message: `policy "${policy.name}" matches no reserved staged slot; ignored.`,
          });
          continue;
        }
        if (overrides.has(policy.name)) {
          this.pendingDiagnostics.push({
            capability: capability.name,
            phase: "register",
            level: "warn",
            message: `policy slot "${policy.name}" already filled; "${capability.name}" duplicate ignored.`,
          });
          continue;
        }
        overrides.set(policy.name, policy);
      }
    }

    const options = this.permissionOptions;
    const permission = new PermissionManager({
      ...options,
      mode: options?.mode,
      // The Runner-driven path answers approvals via interrupt/resume (or the live responder
      // in onInterrupt) — never inline through the manager, so it gets no responder here.
      responder: undefined,
      cwd: options?.cwd ?? safeCwd(this.environment),
      pathClass: options?.pathClass ?? this.environment.pathClass(),
      environment: options?.environment ?? this.environment,
      rootEnvironmentName: options?.rootEnvironmentName ?? this.environments.rootName,
      policyOverrides: overrides,
      logger: this.logger,
    });
    this.permissionManager = permission;

    if (saved?.mode !== undefined) this.restorePermissionMode(saved.mode);
    for (const rule of saved?.grants ?? []) permission.applyApproval(rule, { decision: "approved", scope: "session" });
  }

  private restorePermissionMode(mode: PermissionMode): void {
    this.explicitPermissionMode = mode;
    this.permission.setMode(mode);
  }

  /**
   * Persist the session's runtime permission state — after an approve-for-session grant, which
   * is already applied in memory (`PermissionManager.applyApproval`); this is the durable half.
   * Not awaited: a lost grant only means the user is asked again. The frame's
   * `permission.record_approval` stays the audit record of who granted it.
   */
  persistPermissionState(): void {
    void this.durable.write(SESSION_PERMISSION_KEY, () => this.permissionState());
  }

  /** The session-lived permission manager (policy chain + mode + approval memory). Built by
   *  `open` once every capability's policies are known; another session's manager is meaningless,
   *  so it is a field rather than a registry entry. */
  get permission(): PermissionManager {
    if (this.permissionManager === undefined) throw new Error("the permission manager is built during Session.open");
    return this.permissionManager;
  }

  get capabilities(): readonly Capability[] {
    return this.provisionedCapabilities;
  }

  /** PROBE tier: what the capability named `name` published, or undefined when it is not open. */
  service<S = unknown>(name: string): S | undefined {
    if (this.services.has(name)) return this.services.get(name) as S;
    for (const cap of this.provisionedCapabilities) {
      if (cap.services?.has(name)) return cap.services.get(name) as S;
    }
    return undefined;
  }
  /** REQUIRE tier: the same, or a throw naming the capability that would have provided it. */
  requireService<S = unknown>(name: string): S {
    const found = this.service(name);
    if (found === undefined) throw new Error(`no capability named "${name}" is open in this session`);
    return found as S;
  }
  // ── capability services ───────────────────────────────────────────────────────────────
  // One accessor per capability, instead of a facade method per operation.
  //
  // Which tier an accessor belongs to is decided by ONE question: when the capability is not
  // open, is that a FAILURE or an ANSWER?
  //  - A failure → REQUIRE (`T`). Asking for a goal on a session with no goal capability is a
  //    configuration mistake, and the throw names the capability that provides it. Returning
  //    `undefined` here would turn a misconfiguration into a silent no-op.
  //  - An answer → PROBE (`T | undefined`). A session with no MCP has no servers to report; a
  //    session with no background capability has no past runs. The caller has something
  //    sensible to do with "none", and the emptiness stays visible at the call site.
  //
  // To FEATURE-TEST a REQUIRE accessor, use `session.service("goal")`. Not `session.goal?.…`:
  // optional chaining guards a null result, not a throwing getter, so it reads as safe and is
  // not.
  //
  // These accessors are the one place core names capabilities (§3.4 holds for their BEHAVIOUR:
  // the kernel and the assembler know only interfaces). It is a deliberate trade: `session.goal`
  // over `session.requireService("goal")` at 58 call sites, paid for by this class listing eleven
  // capability names. A host's own capability is reached through `session.require(tok)` and
  // needs nothing here.
  //
  // The operations themselves live on the services, where the state they change lives: a goal
  // transition announces itself because `GoalStore` announces it, not because a facade method
  // remembered to.

  /** The workflow manager: the capability's, or the in-memory fallback `open` provides. */
  get workflow(): WorkflowManager {
    return this.requireService<WorkflowManager>("workflow");
  }
  get goal(): GoalStore {
    return this.requireService<GoalStore>("goal");
  }
  get plan(): PlanMode {
    return this.requireService<PlanMode>("plan");
  }
  get todo(): TodoStore {
    return this.requireService<TodoStore>("todo");
  }
  get task(): TaskStore {
    return this.requireService<TaskStore>("task");
  }
  get skills(): SkillsService {
    return this.requireService<SkillsService>("skills");
  }
  get plugins(): PluginManager {
    return this.requireService<PluginManager>("plugins");
  }
  /** The MCP control plane. Absent when no MCP capability is open — hence `get`, not `require`:
   *  a session without MCP has no servers to report, and that is an answer, not a failure. */
  get mcp(): McpSessionService | undefined {
    return this.service<McpSessionService>("mcp");
  }
  newWorkflowJournal(runId: string, parentToolCallId?: string): WorkflowJournal {
    return this.workflow.newJournal(runId, parentToolCallId);
  }
  get compaction(): CompactionService {
    return this.requireService<CompactionService>("compaction");
  }
  /** The PROBE view of the same service, for the loop: absent when compaction is not open. */
  get compactionView(): CompactionService | undefined {
    return this.service<CompactionService>("compaction");
  }
  /** The spawner the Agent/Workflow tools use: the background capability's manager, else the
   *  host-injected `spawner` (`SessionOpenOptions.spawner`). */
  get spawner(): BackgroundSpawner | undefined {
    return this.service<BackgroundManager>("background") ?? this.injectedSpawner;
  }

  /**
   * The durable task ledger — background tasks, subagents and workflow runs.
   *
   * PROBE tier (`| undefined`), unlike the accessors above, and deliberately: a session opened
   * without the background capability has no past runs, which is an ANSWER — so a caller writes
   * `session.background?.listSubagents() ?? []` and the emptiness is visible at the call site
   * instead of hidden inside a facade method. Callers that genuinely require it (stopping a
   * task, detaching a tool call) should say so with `session.requireService("background")`.
   */
  get background(): BackgroundManager | undefined {
    return this.service<BackgroundManager>("background");
  }

  /** The most-recent context-window breakdown (system/tools/messages/injections/free), stamped
   *  by the Runner at each turn boundary and again from every step's request as sent, after every
   *  hook (an extension may rewrite it) — or undefined if no turn has assembled a request yet.
   *  A read-only snapshot: it reflects the last turn sent, not a fresh recomputation. */
  getContextBreakdown(): ContextBreakdown | undefined {
    return this.lastContextBreakdown;
  }

  /** Runner-internal: record the breakdown assembled for the turn about to be sent. */
  recordContextBreakdown(breakdown: ContextBreakdown): void {
    this.lastContextBreakdown = breakdown;
  }

  // ── Conversation log (flat, linear) ──────────────────────────────────────────────────────
  // The log is a single append-only record stream per address (no branching). `getRecords`
  // exposes it read-only for inspection / transcript rendering; `getAuditRecords` the audit
  // shard beside it (approvals, permission-mode changes, capability records, diagnostics).

  /** Every record of an address in append order (for rendering the transcript). Without an
   *  address, every conversation shard — the audit shard is read with `getAuditRecords`. */
  async getRecords(address?: string): Promise<AgentRecord[]> {
    if (this.store === undefined) {
      throw new Error("Session has no store; the conversation log requires a durable store.");
    }
    const records: AgentRecord[] = [];
    for await (const record of this.store.readRecords({ ...(address !== undefined ? { address } : {}) })) records.push(record);
    return records;
  }

  /** The audit shard's records in append order; each names the shard it concerns in `about`. */
  async getAuditRecords(): Promise<AgentRecord[]> {
    if (this.store === undefined) {
      throw new Error("Session has no store; the audit log requires a durable store.");
    }
    return readAudit(this.store);
  }

  // ── live context cache (perf: append across turns instead of replaying the log) ──
  /** @internal The kept live context for an address, or undefined (cold → caller replays). */
  liveContext(address: string): ConversationContext | undefined {
    return this.liveContexts.get(address);
  }
  /** @internal Cache the live context so the next turn on this address reuses it. */
  setLiveContext(address: string, ctx: ConversationContext): void {
    this.liveContexts.set(address, ctx);
  }
  /**
   * @internal Register a running frame's inbox so `steerTo` can reach it.
   *
   * Called when a subagent frame is forked; the returned function unregisters. Guarded by identity
   * so a late unregister from a finished run cannot evict a newer frame that reused the address.
   */
  registerFrameBus(address: string, bus: SteerBus): () => void {
    this.frameBuses.set(address, bus);
    return () => {
      if (this.frameBuses.get(address) === bus) this.frameBuses.delete(address);
      // A task can settle between the frame's last look at its inbox and this line. Its notice
      // belongs to whoever takes over the frame's work.
      const heir = this.getInbox(address).steer;
      if (heir === bus) return;
      for (const item of bus.queued()) if (item.origin.kind === "background_task") heir.requeue(item);
    };
  }

  isAgentRunning(address: string): boolean {
    return this.frameBuses.has(address)
      || (this.background?.list().some((task) =>
        task.kind === "agent" && joinAddress(task.parentAddress ?? DEFAULT_ADDRESS, task.agentId ?? "") === address) ?? false);
  }

  /**
   * The inbox for news about work started at `address`: that frame's own while it runs, else its
   * nearest running ancestor's — the one its result went to — and finally the main conversation.
   */
  getInbox(address: string): { readonly address: string; readonly steer: SteerBus } {
    for (let at = address; at !== ""; at = at.slice(0, Math.max(0, at.lastIndexOf("/")))) {
      const steer = this.frameBuses.get(at);
      if (steer !== undefined) return { address: at, steer };
    }
    return { address: DEFAULT_ADDRESS, steer: this.steer };
  }

  /**
   * Hand a message to the frame running at `address`; undefined when nobody is there.
   *
   * This is the whole seam an external coordinator needs in order to address a subagent: it can
   * already learn who exists from `agent.started` / `agent.ended` (both carry `address`), but it
   * has no way to reach a child's queue — every frame owns a private `SteerBus`. Deliberately
   * knows nothing about peers, rosters or visibility: those are policy, and policy belongs to
   * whoever is coordinating, not to the engine.
   */
  steerTo(address: string, content: SteerContent, origin: SteerOrigin, options?: SteerOptions): SteerReceipt | undefined {
    const bus = address === DEFAULT_ADDRESS ? this.steer : this.frameBuses.get(address);
    if (bus === undefined) return undefined;
    return bus.steer(content, origin, options);
  }

  /** @internal Cached conversation owner. Durable sessions can always rebuild it from the log. */
  conversationHead(): ConversationHead | undefined {
    return this.activeConversationHead;
  }
  /** @internal Update the cache only after the source-side handoff commit has been flushed. */
  setConversationHead(head: ConversationHead): void {
    this.activeConversationHead = head;
  }
  /** @internal Force the next prompt to fold the handoff chain again. */
  invalidateConversationHead(): void {
    this.activeConversationHead = undefined;
  }
  /** Drop the cached live context(s) so the next turn replays from the store (e.g. after a log
   *  rewrite, or an out-of-band store mutation). Omit `address` to clear all. */
  invalidateLiveContext(address?: string): void {
    this.openingFrames = undefined;
    if (address === undefined) this.liveContexts.clear();
    else this.liveContexts.delete(address);
    this.invalidateConversationHead();
  }

  /** Resolve environment + AGENTS.md for the active runtime frame, cached for this Session. */
  resolveSystemPromptContext(environment: Environment): Promise<SessionPromptContext> {
    return this.systemPromptContexts.resolve(environment, this.compactionView?.revision ?? 0);
  }

  /**
   * The `SessionControls` view handed to capabilities that act on the session (the extension
   * runtime's `ctx.actions`). Bound methods over the same public operations a host would call —
   * no new reach, just a typed handle that does not leak the whole Session.
   */
  controls(): SessionControls {
    return {
      abort: (reason) => this.abort(reason),
      compact: async (options) => this.compaction.request(options),
      getContextBreakdown: () => this.getContextBreakdown(),
      setModel: (model) => this.setModel(model),
      setThinking: (level) => this.setThinking(level),
    };
  }

  /**
   * Cancel the session: every run riding `session.signal` unwinds as `status: "aborted"`.
   * The reason is shaped as an `AbortError` so the loop classifies it as cancellation rather
   * than as a failure (see `isAbortError`). Idempotent — a second call is a no-op.
   */
  abort(reason?: string): void {
    if (this.ownController.signal.aborted) return;
    this.ownController.abort(abortReason(reason ?? "session aborted"));
  }

  /** Switch the session's model. A `provider/model` id survives a reopen; a built `ChatModel` cannot. */
  setModel(model: string | ChatModel): void {
    this.modelOverride = model;
    if (this.openingSettings?.pending) {
      this.openingSettings.pending[SESSION_MODEL_KEY] = typeof model === "string" ? model : null;
      return;
    }
    void this.durable.write(SESSION_MODEL_KEY, () => (typeof this.modelOverride === "string" ? this.modelOverride : null));
  }
  setDefaultThinking(level: ThinkingLevel): void {
    this.thinkingOverride ??= level;
  }
  setThinking(level: ThinkingLevel): void {
    this.thinkingOverride = level;
    if (this.openingSettings?.pending) {
      this.openingSettings.pending[SESSION_THINKING_KEY] = level;
      return;
    }
    void this.durable.write(SESSION_THINKING_KEY, () => this.thinkingOverride);
  }
  /**
   * Switch the permission mode. Takes effect in memory immediately — policies read the
   * manager's mode lazily at each tool authorization, so the next tool call (mid-turn
   * included) sees it. The returned promise settles when the mode is also journaled
   * (so it survives reopen) and REJECTS if that persistence fails, so callers who care
   * about durability can surface the failure. Fire-and-forget callers may ignore it:
   * the in-memory switch has already happened, and the failure is still logged (the
   * rejection is pre-handled internally, so ignoring it never trips unhandledRejection).
   */
  setPermissionMode(mode: PermissionMode): Promise<void> {
    this.explicitPermissionMode = mode;
    this.permission.setMode(mode);
    if (this.store === undefined) return Promise.resolve();
    if (this.openingSettings?.pending) {
      this.openingSettings.pending[SESSION_PERMISSION_KEY] = this.permissionState();
      return Promise.resolve();
    }
    // The audit trail of the change, best effort; the stored state is what a reopen reads, and
    // what the returned promise waits for.
    appendAudit(this.store, { type: "permission.set_mode", mode }, DEFAULT_ADDRESS).catch((error: unknown) => {
      this.logger.log("warn", "failed to journal permission.set_mode", { error: error instanceof Error ? error.message : String(error) });
    });
    return this.durable.write(SESSION_PERMISSION_KEY, () => this.permissionState());
  }
  get modelSetting(): string | ChatModel | undefined {
    return this.modelOverride;
  }
  get thinkingSetting(): ThinkingLevel | undefined {
    return this.thinkingOverride;
  }
  get permissionModeSetting(): PermissionMode | undefined {
    return this.permission.mode;
  }

  drainDiagnostics(): CapabilityDiagnostic[] {
    return this.pendingDiagnostics.splice(0, this.pendingDiagnostics.length);
  }

  private sandboxKeepalives: SandboxKeepalive[];
  /** How to give back each live additional environment this session resolved, by name. */
  private readonly environmentReleases = new Map<string, EnvironmentRelease>();
  private turnActive = false;
  private lockUsers = 0;

  /** Includes callers waiting for a turn or an environment / extension change. */
  get hasRunLockUsers(): boolean {
    return this.lockUsers !== 0;
  }

  async withRunLock<T>(body: () => Promise<T>): Promise<T> {
    this.lockUsers++;
    const prev = this.runChain;
    let release!: () => void;
    this.runChain = new Promise<void>((resolve) => (release = resolve));
    await prev;
    this.turnActive = true;
    try {
      await Promise.all(this.sandboxKeepalives.map((keepalive) => keepalive.renew()));
      return await body();
    } finally {
      this.turnActive = false;
      // Another process can run a standalone session between consecutive runs.
      if (!this.ownsExecutionBetweenRuns) this.interruption = undefined;
      this.lockUsers--;
      release();
    }
  }

  /** Record position available to synchronous observers of a committed event. */
  committedSequence(eventId: string): string | undefined {
    return this.eventPublisher.committedSequence(eventId);
  }

  flushEvents(): Promise<void> {
    return this.eventPublisher.flush();
  }

  /**
   * Close the session: flush telemetry and the store, then close the scope — which disposes
   * every capability provision in reverse order (each under a deadline) and finally the
   * session's own infrastructure. Every call returns the SAME promise, so a second caller
   * (or the facade above) waits for the teardown instead of returning while it is still running.
   */
  close(): Promise<void> {
    if (this.closing !== undefined) return this.closing;
    this.closing = this.isOpen ? this.runClose() : Promise.resolve();
    return this.closing;
  }

  private async runClose(): Promise<void> {
    for (const keepalive of this.sandboxKeepalives) keepalive.close();
    const releases = new Map(this.environmentReleases);
    this.environmentReleases.clear();
    await this.releaseEnvironments(releases);
    this.isOpen = false;
    this.interruption = undefined;
    this.ownsExecutionBetweenRuns = false;
    this.systemPromptContexts.clear();
    this.unsubscribeTracing?.();
    this.unsubscribeTelemetry?.();
    this.provisionedCapabilities = [];
    try {
      await withTimeout(Promise.resolve(this.tracing?.forceFlush()), CLOSE_TIMEOUT_MS);
    } catch (error) {
      this.pendingDiagnostics.push({
        capability: "tracing",
        phase: "stop",
        level: "warn",
        message: `forceFlush failed/timed out: ${messageOf(error)}`,
      });
      this.logger.log("warn", "tracing forceFlush failed/timed out", { capability: "tracing", phase: "stop", error: messageOf(error) });
    }
    try {
      await withTimeout(this.eventPublisher.flush(), STORE_FLUSH_TIMEOUT_MS);
      await withTimeout(this.durable.flush(), STORE_FLUSH_TIMEOUT_MS);
      await withTimeout(Promise.resolve(this.store?.flush?.()), STORE_FLUSH_TIMEOUT_MS);
    } catch (error) {
      this.pendingDiagnostics.push({
        capability: "store",
        phase: "stop",
        level: "warn",
        message: `store flush failed/timed out: ${messageOf(error)}`,
      });
      this.logger.log("warn", "store flush failed/timed out", { capability: "store", phase: "stop", error: messageOf(error) });
    }
    // Capabilities go down in reverse open order, each under CLOSE_TIMEOUT_MS: a straggler is
    // abandoned (and logged) so close() can never hang on one of them, and a failure is isolated
    // so the ones after it still get torn down. The environment is NOT closed here: its lifetime
    // belongs to whoever created it, and a sandbox usually outlives any one session.
    for (const cap of [...this.openedForClose].reverse()) {
      if (cap.closeSession === undefined) continue;
      try {
        await withTimeout(Promise.resolve(cap.closeSession()), CLOSE_TIMEOUT_MS);
      } catch (error) {
        this.pendingDiagnostics.push({ capability: cap.name, phase: "stop", level: "warn", message: `closeSession failed/timed out: ${messageOf(error)}` });
        this.logger.log("warn", `capability "${cap.name}" closeSession failed/timed out`, { capability: cap.name, phase: "stop", error: messageOf(error) });
      }
    }
    this.services.clear();
  }

  /** Public URL for a port inside the environment, or undefined when the backend can't expose one. */
  async resolveExposedPort(port: number): Promise<string | undefined> {
    return await this.environment.sandbox.getUrl(port);
  }
}

function safeCwd(environment: Environment): string {
  try {
    return environment.getcwd();
  } catch {
    return "";
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Plain text of a message content (string, or the text parts of a content array). */
/**
 * `AbortController.abort(x)` stores `x` verbatim as `signal.reason`, and `throwIfAborted()`
 * rethrows exactly that. The loop classifies cancellation by `error.name === "AbortError"`
 * (`isAbortError`), so a caller-supplied reason has to be wrapped, or an intentional abort
 * would surface as a run failure.
 */
export function abortReason(message: string): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

// ── Environment declaration ─────────────────────────────────────────────────────────────

interface ResolvedEnvironments {
  readonly table: EnvironmentTable;
  /** A declaration to store once the open succeeds (the first open of a multi-environment session). */
  readonly declare?: EnvironmentDeclaration;
  /** What to tell every frame at its next turn boundary (unavailable / changed environments). */
  readonly notice?: string;
  readonly warnings: readonly string[];
  /** How to give back each instance this open resolved, by name. */
  readonly releases: ReadonlyMap<string, EnvironmentRelease>;
}

/** Gives back one resolved environment instance; safe to call more than once. */
type EnvironmentRelease = () => Promise<void>;

function releaseOnce(release: (environment: Environment) => void | Promise<void>, environment: Environment): EnvironmentRelease {
  let done: Promise<void> | undefined;
  return () => (done ??= Promise.resolve().then(() => release(environment)));
}

/** Release every entry, ignoring failures: used only to undo an open or update that failed. */
async function releaseAll(releases: ReadonlyMap<string, EnvironmentRelease>): Promise<void> {
  await Promise.allSettled([...releases.values()].map((release) => release()));
}

function tableInputOf(input: SessionEnvironmentInput, environment: Environment): EnvironmentTableEntryInput {
  return {
    name: input.name,
    environment,
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.identity !== undefined ? { identity: input.identity } : {}),
    ...(input.subagentAccess !== undefined ? { subagentAccess: input.subagentAccess } : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
  };
}

/**
 * Build this open's environment table. With a stored declaration, the DECLARATION decides what
 * the session has and what the model is told; the open only supplies instances. Without one, the
 * instances handed in become the declaration (stored after the open when there is more than one).
 */
async function resolveEnvironmentTable(
  opts: SessionOpenOptions,
  root: Environment,
  resolve: (binding: Environment | EnvironmentFactory) => Promise<Environment>,
): Promise<ResolvedEnvironments> {
  const given = opts.additionalEnvironments ?? [];
  const stored = opts.store === undefined ? undefined : parseEnvironmentDeclaration(await opts.store.getState(SESSION_ENVIRONMENTS_KEY));

  const releases = new Map<string, EnvironmentRelease>();
  if (stored === undefined) {
    // First declaration: every instance must resolve now — there is nothing to fall back to.
    const additional: EnvironmentTableEntryInput[] = [];
    try {
      for (const input of given) {
        const environment = await resolve(input.environment);
        if (input.release !== undefined) releases.set(input.name, releaseOnce(input.release, environment));
        additional.push(tableInputOf(input, environment));
      }
      const table = new EnvironmentTable(
        { name: opts.environmentName ?? DEFAULT_ROOT_ENVIRONMENT_NAME, environment: root },
        additional,
        opts.subagentEnvironmentAccess !== undefined ? { subagentAccess: opts.subagentEnvironmentAccess } : {},
      );
      return { table, ...(table.size > 1 ? { declare: declarationOf(table) } : {}), warnings: [], releases };
    } catch (error) {
      await releaseAll(releases);
      throw error;
    }
  }

  if (opts.environmentName !== undefined && opts.environmentName !== stored.root) {
    throw new EnvironmentTableError(`this session's root environment is "${stored.root}", not "${opts.environmentName}"`);
  }
  const declared = new Set(stored.environments.map((entry) => entry.name));
  const undeclared = given.filter((input) => !declared.has(input.name) || input.name === stored.root).map((input) => input.name);
  if (undeclared.length > 0) {
    throw new EnvironmentTableError(
      `environment ${undeclared.map((name) => `"${name}"`).join(", ")} is not declared by this session (it has ${stored.environments.map((e) => `"${e.name}"`).join(", ")}); add it with updateEnvironments`,
    );
  }
  const byName = new Map(given.map((input) => [input.name, input]));
  const warnings: string[] = [];
  const unavailable: string[] = [];
  const drifted: string[] = [];
  const entries: EnvironmentTableEntryInput[] = [];
  for (const entry of stored.environments) {
    const base = {
      name: entry.name,
      snapshot: entry.snapshot,
      ...(entry.description !== undefined ? { description: entry.description } : {}),
      ...(entry.subagentAccess !== undefined ? { subagentAccess: entry.subagentAccess } : {}),
      ...(entry.metadata !== undefined ? { metadata: entry.metadata } : {}),
    };
    let environment: Environment | undefined;
    let identity: string | undefined;
    if (entry.name === stored.root) {
      environment = root;
    } else {
      const input = byName.get(entry.name);
      if (input !== undefined) {
        identity = input.identity;
        try {
          environment = await resolve(input.environment);
          if (input.release !== undefined) releases.set(entry.name, releaseOnce(input.release, environment));
        } catch (error) {
          warnings.push(`environment "${entry.name}" could not be opened: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    if (environment === undefined) {
      unavailable.push(entry.name);
      entries.push({ ...base, environment: unavailableEnvironment(entry.name), available: false });
      continue;
    }
    const drift = snapshotDrift(entry.snapshot, snapshotOf(environment));
    if (drift.length > 0) drifted.push(`- \`${entry.name}\`: ${drift.join("; ")}`);
    entries.push({ ...base, environment, ...(identity !== undefined ? { identity } : {}) });
  }
  const [rootEntry, ...rest] = entries;
  let table: EnvironmentTable;
  try {
    table = new EnvironmentTable(rootEntry!, rest, stored.subagentAccess !== undefined ? { subagentAccess: stored.subagentAccess } : {});
  } catch (error) {
    await releaseAll(releases);
    throw error;
  }
  const lines: string[] = [];
  if (unavailable.length > 0) {
    lines.push(`Not connected right now: ${unavailable.map((name) => `\`${name}\``).join(", ")}. Calls with that target will fail until it is reconnected; work on the others, or tell the user.`);
  }
  if (drifted.length > 0) lines.push("Changed since the Environments section was written:", ...drifted);
  return { table, ...(lines.length > 0 ? { notice: lines.join("\n") } : {}), warnings, releases };
}
