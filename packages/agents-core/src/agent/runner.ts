import { composeBeforeRun } from "./compose-hooks.ts";
import { ExecutionBudget, type ExecutionUsage } from "../conversation/turn.ts";
import type { ChatModel } from "../llm/define-model.ts";
import type { AssistantMessage, Message, Usage } from "../protocol/index.ts";
import { emptyUsage } from "../llm/usage.ts";
import { isMaxStepsExceededError } from "../conversation/errors.ts";
import { ConversationContext, readShardTail } from "../conversation/context.ts";
import type { Environment } from "../tool/environment.ts";
import type { EnvironmentTable } from "../tool/environment-table.ts";
import type { BackgroundSpawner } from "../tool/background.ts";
import type { ExecutionPolicy } from "../tool/types.ts";
import { PermissionManager } from "../permission/manager.ts";
import type { ApprovalResponse, Responder } from "../permission/types.ts";
import type { RunContext } from "../capabilities/capability.ts";
import { assembleCapabilities, type AssembledCapabilities } from "../capabilities/assembler.ts";
import {
  type EventSink,
  IterableSink,
  type RunHandle,
} from "../events/index.ts";
import { DEFAULT_ADDRESS, USER_PROMPT_ORIGIN, type AgentRecord, type SessionStore } from "../store/index.ts";
import type { PromptOrigin } from "../store/index.ts";
import type { SteerBus } from "../conversation/steer.ts";
import {
  applyInterruptionAnswers,
  findAnchoredAssistant,
  newInterruptionId,
  parseInterruptionState,
  type InterruptAnswer,
  type InterruptionFrame,
  type InterruptionState,
  type PendingRunInterrupt,
} from "../conversation/interruption.ts";
import { abortReason, Session, type ConversationHead, type SessionOpenOptions, type RunSession } from "./session.ts";
import { Agent, type AgentRunContext } from "./agent.ts";
import type { SubagentInfo, SubagentProvider } from "./profiles.ts";
import {
  runInputGuardrails,
  isGuardrailTripwireError,
  type GuardrailStage,
  type GuardrailTripwireError,
} from "./guardrail.ts";
import type { SubagentExecutor } from "./subagent-executor.ts";
import { SessionInterruptedError } from "./errors.ts";
import { assertGraphUnambiguous, duplicateAgentNames, findAgentByName, findAgentsByName } from "./graph.ts";
import { AgentRun } from "../loop/agent-run.ts";
import {
  appendHookContext,
  emitRunEvent,
  historyChangeEmitter,
  createRunContext,
} from "./run-support.ts";

/**
 * Runner configuration — VALUES, not lifetimes. Everything with a lifetime (environment, store,
 * events, responder, permission options, capabilities' services) is passed to `Session.open`:
 * hook fills for each session the Runner opens itself.
 */
export interface RunnerConfig<TContext = unknown> {
  readonly resolveModel?: (modelId: string) => ChatModel | Promise<ChatModel>;
  /**
   * Called once per session the Runner opens on its own (no `RunOptions.session`): return
   * everything that session is built from — its capabilities and the objects it depends on
   * (store, environment, permission options, …). A caller-supplied session never comes through
   * here. `sessionId` and `signal` are the Runner's to set and are overwritten if returned.
   */
  readonly session?: (ctx: { readonly sessionId: string | undefined }) => SessionOpenOptions | Promise<SessionOpenOptions>;
  readonly maxTurns?: number;
  readonly maxStepsPerTurn?: number;
  readonly maxRetriesPerStep?: number;
  /** Runtime source of subagents the `Agent` tool can spawn/resume beyond static `subagents`. */
  readonly subagentProvider?: SubagentProvider<TContext>;
  /**
   * Cap on concurrent subagents spawned from the ROOT frame of one session (nested spawns are
   * deliberately exempt — see `getSpawnLimiter`). Defaults to the same shape the Workflow tool
   * uses; `0` or less disables queuing.
   */
  readonly maxConcurrentSubagents?: number;
  /**
   * Expose the builtin `Workflow` tool (default true).
   *
   * Set false when the host supplies its own workflow orchestration and two
   * overlapping tools would leave the model guessing which to call. This is
   * narrower than dropping `subagentProvider`: subagents stay available and the
   * `Agent` tool is untouched — only `Workflow` is withheld.
   */
  readonly workflowTool?: boolean;
  /**
   * Tools no run offers, by name, wherever they come from (the agent's own, a capability's, an MCP
   * server's, `Agent`/`Workflow`). Left out of the request and of what a program can call, so a
   * call to one fails as an unknown tool. Subagents inherit it.
   */
  readonly disabledTools?: readonly string[];
}

export type AgentInput = string | Message[];

/**
 * `skipped` — a capability answered the prompt itself (`beforeRun` returned `handled`), so no
 * turn ran and no model was called. It is a SUCCESS state: the caller gets an `output`, just
 * not one the model produced.
 */
export type RunStatus = "completed" | "interrupted" | "max_turns" | "aborted" | "error" | "guardrail_blocked" | "skipped";

/** Which guardrail aborted a `guardrail_blocked` run — the batteries-included facade (Harness)
 *  synthesizes this instead of throwing; the low-level `Runner.run` still throws (OpenAI parity). */
export interface RunGuardrailBlock {
  readonly stage: GuardrailStage;
  readonly guardrail: string;
  readonly agent?: string;
}

/** Why a run ended with `status: "error"`. */
export interface RunError {
  readonly message: string;
}

interface RunResultBase {
  /** Agent that owns the conversation after this run and should receive the next prompt. */
  readonly finalAgent: string;
  /** Root conversation shard owned by `finalAgent`. */
  readonly activeAddress: string;
  readonly output: string;
  readonly messages: Message[];
  readonly usage: Usage;
  readonly executionUsage?: ExecutionUsage;
}

export interface CompletedRunResult extends RunResultBase {
  readonly status: "completed";
}

export interface InterruptedRunResult extends RunResultBase {
  readonly status: "interrupted";
  /** The approvals and tool input requests awaiting an answer, flattened across every paused
   *  frame. Feed the answers back through `Runner.resume`. */
  readonly interruptions: readonly PendingRunInterrupt[];
}

export interface GuardrailBlockedRunResult extends RunResultBase {
  readonly status: "guardrail_blocked";
  readonly guardrail: RunGuardrailBlock;
}

export interface FailedRunResult extends RunResultBase {
  readonly status: "error";
  readonly error: RunError;
}

export interface StoppedRunResult extends RunResultBase {
  readonly status: "max_turns" | "aborted" | "skipped";
}

/** How a run ended. Discriminated on `status`: narrow it to reach what that outcome carries. */
export type RunResult =
  | CompletedRunResult
  | InterruptedRunResult
  | GuardrailBlockedRunResult
  | FailedRunResult
  | StoppedRunResult;

/** Input to `Runner.resume` — the paused run's control tree plus the caller's answers. */
export interface ResumeInput {
  /** Persisted interruption state. Re-read it from the store before resuming (e.g. after a
   *  crash left `phase: "recovery_required"`); a stale copy (older revision) is rejected. */
  readonly interruption: InterruptionState;
  /** Answers keyed by approvalId (or a unique toolCallId), routed to pending entries by kind. */
  readonly answers: Record<string, InterruptAnswer>;
}

export interface RunOptions<TContext = unknown> {
  readonly context?: TContext;
  /** Id for the runner-owned session opened (and closed) for this call. Ignored only when it
   *  matches `session.id`; setting both to different values throws. */
  readonly sessionId?: string;
  readonly maxTurns?: number;
  readonly signal?: AbortSignal;
  /** Reuse an existing open session (the caller keeps ownership; the runner won't close it). */
  readonly session?: Session;
  /** Structured provenance for fresh input. Omit for an ordinary user prompt. */
  readonly inputOrigin?: PromptOrigin;
  /** Replaces `RunnerConfig.subagentProvider` for this run. `null` means no runtime subagents. */
  readonly subagentProvider?: SubagentProvider<TContext> | null;
  readonly subagentExecutor?: SubagentExecutor | false;
  /** Replaces `RunnerConfig.maxConcurrentSubagents` for this run. */
  readonly maxConcurrentSubagents?: number;
  /** Replaces `RunnerConfig.workflowTool` for this run. */
  readonly workflowTool?: boolean;
  /** Replaces `RunnerConfig.disabledTools` for this run. */
  readonly disabledTools?: readonly string[];
}

/**
 * What every frame of one run shares: the session's objects and this run's settings. Built once
 * (`beginRun`) and never changed; subagents hold the same object as the agent that spawned them.
 */
export interface RunShared<TContext> {
  readonly runId: string;
  readonly sessionId: string;
  /** The part of the session a run may touch, not the full `Session`: see `RunSession`. */
  readonly session: RunSession;
  readonly context: TContext | undefined;
  readonly events: EventSink;
  /** The session's named environments. A table of one = the single-environment session. */
  readonly environments?: EnvironmentTable;
  readonly store?: SessionStore;
  readonly responder?: Responder;
  readonly execution: ExecutionPolicy;
  readonly background?: BackgroundSpawner;
  readonly subagentExecutor?: SubagentExecutor | false;
  readonly subagentProvider?: SubagentProvider<TContext>;
  /** Root-frame spawn concurrency cap (see RunnerConfig). */
  readonly maxConcurrentSubagents?: number;
  /** False when the host withholds the builtin `Workflow` tool (see RunnerConfig). */
  readonly workflowTool?: boolean;
  /** Tools this run never offers (see RunnerConfig). */
  readonly disabledTools?: readonly string[];
  readonly permission: PermissionManager;
  readonly capabilities: AssembledCapabilities;
  /** Turns a model id into a model (see RunnerConfig). */
  readonly resolveModel?: (modelId: string) => ChatModel | Promise<ChatModel>;
  /** For an agent that sets no `maxStepsPerTurn` of its own. */
  readonly maxStepsPerTurn?: number;
  readonly maxRetriesPerStep?: number;
}

/**
 * One agent's frame in a run. Agents of one run work at the same time in one `Session`, so the
 * session cannot hold this: each `AgentRun` has its own.
 *
 * Every field below `run` belongs to this frame alone. None is optional: `deriveChild` has to
 * say what a child gets for each, so a new field cannot reach children by accident.
 */
export interface RunState<TContext> {
  /** Shared by the whole tree of frames, by reference. */
  readonly run: RunShared<TContext>;
  readonly frameId: string;
  readonly agentInstanceId: string;
  /** Unset for root. */
  readonly parentFrameId: string | undefined;
  /** The journal shard and event address. A handoff moves the frame to a new one. */
  address: string;
  /** Tool call that spawned this (sub-)agent; surfaced on `agent_start`. Unset for root. */
  readonly parentToolCallId: string | undefined;
  /** The model of the agent that spawned this frame, for a child that declares none. Unset for root. */
  readonly inheritedModel: string | ChatModel | undefined;
  readonly signal: AbortSignal;
  /** Turns and tokens spent by this frame. */
  readonly budget: ExecutionBudget;
  /** This frame's inbox. */
  readonly steer: SteerBus;
  /** This frame's home environment instance: where a call without `target` runs. */
  readonly environment: Environment;
  /** Name of this frame's home environment in `run.environments` (default: the table's root). */
  readonly homeEnvironment: string | undefined;
  /** Names this frame may target (its home always included). Undefined = the whole table. */
  readonly reachableEnvironments: readonly string[] | undefined;
  answers: Record<string, ApprovalResponse> | undefined;
  /** Input answers for suspended tool calls being resumed (toolCallId -> data). */
  inputAnswers: Readonly<Record<string, unknown>> | undefined;
  /** Paused tree being resumed. Agent tools use it to locate child continuations. */
  interruption: InterruptionState | undefined;
}

/** Overrides applied when forking a child runtime frame from a parent (see `deriveChild`). */
export interface DeriveOptions {
  /** The child's journal shard / event address (e.g. `main/<agentId>`). */
  readonly address: string;
  /** The spawning tool call; surfaced on the child's `agent_start`. */
  readonly parentToolCallId?: string;
  /** Per-child abort (background / workflow per-agent); defaults to the parent's. */
  readonly signal?: AbortSignal;
  /** Isolated environment (e.g. a workflow worktree); defaults to the parent's. */
  readonly environment?: Environment;
  /**
   * The child's home environment by name, when it is sent to another environment of the table
   * (the Agent tool's `target`). Set together with `environment` (that entry's instance).
   */
  readonly homeEnvironment?: string;
  /** Names the child may target; defaults to what the parent could reach. */
  readonly reachableEnvironments?: readonly string[];
  /** Stable instance identity for a fresh child. Defaults to the address tail. */
  readonly agentInstanceId?: string;
  /** Restore this child frame instead of minting a fresh one. */
  readonly resumeFrame?: InterruptionFrame;
}

/**
 * What a spawning tool needs: resolve a sub-agent type, fork a child runtime, and run it.
 * `run` starts an `AgentRun`; the subagent / Agent / Workflow tools all share one of these. Built by
 * `loop/toolset.ts` (`deriveChild` in `run-support.ts` is the single place child frames are
 * minted).
 */
export interface SubagentSpawner<TContext> {
  /** Available sub-agent types = static `subagents` ∪ runtime provider agents. */
  readonly available: readonly SubagentInfo[];
  /** Type spawned when none is named (prefers `coder`, else the first available). */
  readonly defaultType: string;
  readonly parentName?: string;
  /** Resolve a type to an `Agent` (static graph wins over the provider). */
  resolve(type: string): Promise<Agent<TContext> | undefined>;
  /** Resolve an active handoff target within a subagent definition graph. */
  resolveInGraph(root: Agent<TContext>, key: string): Agent<TContext> | undefined;
  /** Fork a child runtime frame from the parent this spawner was made for. */
  derive(opts: DeriveOptions): RunState<TContext>;
  /** Run an agent to completion in its frame (`AgentRun`). */
  run(
    agent: Agent<TContext>,
    context: ConversationContext,
    state: RunState<TContext>,
    resumeFrom?: AssistantMessage,
  ): Promise<RunResult>;
  /** Build a run context (sessionId/address/signal/context) for a child frame, e.g. for guardrails. */
  createRunContext(state: RunState<TContext>): AgentRunContext<TContext>;
}

/**
 * Runs sharing one `Session` object are serialized (`Session.withRunLock`). Nothing here excludes
 * a run of the same session id through another object or process: a host that opens a session per
 * request must own the id itself, or the runs fork the conversation. Managed workers do so with
 * the lease they claim work under.
 */
export class Runner<TContext = unknown> {
  private readonly config: RunnerConfig<TContext>;

  constructor(config: RunnerConfig<TContext> = {}) {
    this.config = config;
  }

  async run(agent: Agent<TContext>, input: AgentInput, opts?: RunOptions<TContext>): Promise<RunResult> {
    const { session, owned } = await this.acquireSession(opts);
    try {
      return await session.withRunLock(() => {
        // Cancelled while queued behind another run: leave without touching the session —
        // no reconcile, no context replay, no `agent.started` on the log.
        opts?.signal?.throwIfAborted();
        return this.execute(agent, input, opts, session);
      });
    } finally {
      if (owned) await session.close();
    }
  }

  runStream(agent: Agent<TContext>, input: AgentInput, opts?: RunOptions<TContext>): RunHandle<RunResult> {
    const pull = new IterableSink();
    const completed = (async () => {
      // One-shot pull sessions emit straight to `pull` (the bus IS the iterable). For a
      // shared session, subscribe `pull` to its bus so we never replace the channel (Invariant 4).
      const { session, owned } = await this.acquireSession(opts, pull);
      let unsub: (() => void) | undefined;
      try {
        return await session.withRunLock(() => {
          // Cancelled while queued behind another run: leave without touching the session —
          // no reconcile, no context replay, no `agent.started` on the log.
          opts?.signal?.throwIfAborted();
          // Subscribe only now, holding the lock: subscribing while queued would hand this
          // stream the tail of the run ahead of it (its inputs and answers) before its own.
          if (!owned) unsub = session.events.subscribe((ev) => void pull.emit(ev));
          return this.execute(agent, input, opts, session);
        });
      } finally {
        unsub?.();
        pull.close();
        if (owned) await session.close();
      }
    })().catch((error: unknown) => {
      // A session that fails to open throws before anything closes `pull` — a consumer iterating
      // the handle would hang forever waiting for a stream that never opens.
      pull.close();
      throw error;
    });
    // Avoid an unhandled rejection if the caller only iterates and never awaits `completed`.
    completed.catch(() => undefined);
    return {
      [Symbol.asyncIterator]: () => pull[Symbol.asyncIterator](),
      completed,
    };
  }

  /** Continue an interrupted run. Mirrors `run(agent, input, opts)`: the second argument is
   *  the resume input (paused control tree + answers) instead of a fresh prompt. */
  async resume(
    rootAgent: Agent<TContext>,
    input: ResumeInput,
    opts?: RunOptions<TContext>,
  ): Promise<RunResult> {
    const { interruption, answers } = input;
    assertGraphUnambiguous(rootAgent);
    const parsed = parseInterruptionState(interruption);
    const baseOpts = opts;
    const { session, owned } = await this.acquireSession(baseOpts);
    // Reopening a session: orphaned background subagents (running from a dead process) → lost.
    await session.background?.reconcileSubagents();
    try {
      return await session.withRunLock(async () => {
        baseOpts?.signal?.throwIfAborted();
        if (!session.store) throw new Error("Cannot resume an interrupted run without a durable session store.");
        const current = await session.currentInterruption();
        if (current === null) throw new Error("Cannot resume: this session has no persisted interruption state.");
        if (current.interruptionId !== parsed.interruptionId || current.revision !== parsed.revision) {
          throw new Error(
            `Cannot resume stale interruption state (expected ${current.interruptionId}@${current.revision}, received ${parsed.interruptionId}@${parsed.revision}).`,
          );
        }
        const rootFrame = current.frames[current.rootFrameId]!;
        const active = findAgentByName(rootAgent, rootFrame.agent.key);
        if (!active) {
          throw new Error(`Cannot resume: agent "${rootFrame.agent.key}" not found in the provided agent graph.`);
        }
        const updated = applyInterruptionAnswers(current, answers);
        session.setConversationHead({ agentKey: active.name, address: rootFrame.address });
        const state = await this.beginRun(session, baseOpts, updated);
        let context: ConversationContext | undefined;
        try {
          await session.persistInterruption(updated);
          // History is the log's job — replay it (the active agent's shard) to rebuild context.
          context = await session.openFrameContext(rootFrame.address);
          session.setLiveContext(rootFrame.address, context);
          const resumeFrom = findAnchoredAssistant(context.messages, rootFrame.anchor);
          const result = await new AgentRun(active, context, state).run({ resumeFrom });
          if (result.status !== "interrupted") {
            await (session.liveContext(state.address) ?? context).flush();
            await session.persistInterruption(null);
          }
          return result;
        } catch (error) {
          // A known terminal outcome consumes this batch. Only uncertain failures need recovery.
          if (context && (isGuardrailTripwireError(error) || isMaxStepsExceededError(error))) {
            const activeContext = session.liveContext(state.address) ?? context;
            if (isGuardrailTripwireError(error)) recordBlock(state, activeContext, error);
            await activeContext.flush();
            await session.persistInterruption(null);
            throw error;
          }
          await session.markInterruptionRecovery();
          throw error;
        } finally {
          await this.settleRun(session, state, context);
        }
      });
    } finally {
      if (owned) await session.close();
    }
  }

  // Internals.

  /** Reuse the caller's session, or open one for this run. `owned` means we created it and the
   *  caller of this method must close it. */
  private async acquireSession(
    opts: RunOptions<TContext> | undefined,
    eventsOverride?: EventSink,
  ): Promise<{ session: Session; owned: boolean }> {
    if (opts?.session) {
      // An explicit session wins, but a contradictory sessionId is a caller bug — surface
      // it instead of silently ignoring one of the two.
      if (opts.sessionId !== undefined && opts.sessionId !== opts.session.id) {
        throw new Error(
          `RunOptions.session (id "${opts.session.id}") and RunOptions.sessionId ("${opts.sessionId}") disagree; pass one of them, or make them match.`,
        );
      }
      return { session: opts.session, owned: false };
    }
    const fromHook = (await this.config.session?.({ sessionId: opts?.sessionId })) ?? {};
    const session = await Session.open({
      ...fromHook,
      // A one-shot pull stream IS the session's event bus (Invariant 4); it wins over the hook's.
      ...(eventsOverride !== undefined ? { events: eventsOverride } : {}),
      ...(opts?.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
      ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
    });
    return { session, owned: true };
  }

  /** Resolve the durable conversation owner by following committed handoffs from `main`. */
  private async resolveConversationHead(
    session: Session,
    rootAgent: Agent<TContext>,
  ): Promise<{ agent: Agent<TContext>; address: string }> {
    const cached = session.conversationHead();
    if (cached !== undefined) {
      const matches = findAgentsByName(rootAgent, cached.agentKey);
      if (matches.length === 0) {
        throw new Error(
          `Cannot continue session: active agent "${cached.agentKey}" is not present in the provided agent graph.`,
        );
      }
      if (matches.length === 1) return { agent: matches[0]!, address: cached.address };
      // Several distinct agents share the cached name: the cache stores only the name, so it
      // cannot say WHICH object owns the conversation. Fall through to the cold walk below —
      // it resolves along committed handoff edges, which stays correct under duplicate names.
    }

    let head: ConversationHead = { agentKey: rootAgent.name, address: DEFAULT_ADDRESS };
    let current = rootAgent;
    const store = session.store;
    if (store !== undefined) {
      const visited = new Set<string>();
      let expectedAcceptance: { handoffId: string; fromAddress: string } | undefined;

      while (true) {
        if (visited.has(head.address)) {
          throw new Error(`Cannot continue session: handoff chain contains a cycle at "${head.address}".`);
        }
        if (visited.size >= 64) {
          throw new Error("Cannot continue session: handoff chain exceeds 64 transfers.");
        }
        visited.add(head.address);

        // From the shard's newest checkpoint: a committed handoff freezes the shard, so it is
        // always after the last checkpoint, and the tail is all the live context needs.
        const records = await readShardTail(store, head.address);
        const accepted = (from: readonly AgentRecord[]): boolean =>
          from.some(
            (record) =>
              record.type === "agent.handoff.accepted" &&
              record.handoffId === expectedAcceptance!.handoffId &&
              record.fromAddress === expectedAcceptance!.fromAddress,
          );
        // The acceptance opens the target shard, so a compaction there has since moved the
        // tail past it: only then is the rest of the shard worth reading to find it.
        if (expectedAcceptance !== undefined && !accepted(records) && !accepted(await readWholeShard(store, head.address))) {
          throw new Error(
            `Cannot continue session: handoff "${expectedAcceptance.handoffId}" points to uninitialized shard "${head.address}".`,
          );
        }

        const committed = records.filter(
          (record): record is Extract<AgentRecord, { type: "agent.handoff" }> & {
            handoffId: string;
            toAddress: string;
          } =>
            record.type === "agent.handoff" &&
            typeof record.handoffId === "string" &&
            typeof record.toAddress === "string",
        );
        if (committed.length === 0) {
          // Reuse the leaf records we already read to seed the live cache; otherwise the caller
          // would immediately replay the same shard a second time before appending the prompt.
          if (session.liveContext(head.address) === undefined) {
            session.setLiveContext(head.address, await session.frameContextFrom(head.address, records));
          }
          break;
        }
        if (committed.length > 1) {
          throw new Error(`Cannot continue session: frozen shard "${head.address}" has multiple committed handoffs.`);
        }

        const transfer = committed[0]!;
        // This shard's records were written by `current`, so the committed transfer followed one
        // of its own handoff edges. Resolving along that edge (not a global graph search) retraces
        // the original run, so a same-named agent elsewhere in the graph can never capture the
        // conversation — target names only have to be unambiguous within one agent's handoffs.
        const edges = current.handoffs.filter((h) => h.target.name === transfer.to);
        const target = edges[0]?.target;
        if (target === undefined) {
          throw new Error(
            `Cannot continue session: handoff target "${transfer.to}" is not among agent "${current.name}"'s handoffs.`,
          );
        }
        if (edges.some((h) => h.target !== target)) {
          throw new Error(
            `Cannot continue session: agent "${current.name}" has multiple handoff targets named "${transfer.to}".`,
          );
        }
        current = target;
        expectedAcceptance = { handoffId: transfer.handoffId, fromAddress: head.address };
        head = { agentKey: current.name, address: transfer.toAddress };
      }
    }

    session.setConversationHead(head);
    return { agent: current, address: head.address };
  }

  private async execute(
    rootAgent: Agent<TContext>,
    input: AgentInput,
    opts: RunOptions<TContext> | undefined,
    session: Session,
  ): Promise<RunResult> {
    assertGraphUnambiguous(rootAgent);
    // A normal post-crash continuation is a fresh prompt (for example "continue"), not the
    // HITL-specific Runner.resume path. Reconcile durable task ghosts before request recovery
    // inspects them so the recovery note states the truthful terminal `lost` status.
    await session.background?.reconcileSubagents();
    if (await session.checkInterruption()) throw new SessionInterruptedError(session.id);
    await session.recoverLifecycle();
    const head = await this.resolveConversationHead(session, rootAgent);
    const agent = head.agent;
    const state = await this.beginRun(session, opts, undefined, head.address);
    // From here the run holds started capabilities: whatever throws before the main `try` below
    // must still stop them, or they never are — and the session never reaches a quiet point.
    let context!: ConversationContext;
    let runStart!: { input: Message[]; additionalContext?: string; handled?: { output?: string } };
    try {
      // Live runs tolerate duplicate names (edges resolve by object), but durable name-keyed
      // resolution (resume) fails closed on them — warn now, not mid-recovery.
      const duplicates = duplicateAgentNames(rootAgent);
      if (duplicates.length > 0) {
        emitRunEvent(state, {
          type: "warning",
          message: `Agent graph contains duplicate agent names (${duplicates.join(", ")}). Interrupted runs referencing these names cannot be resumed — give agents unique names.`,
        });
      }
      // Continue the conversation. A long-lived session keeps its live context, so we append to it
      // (O(1)) instead of replaying the whole log every turn. Model-visible reminders are ordinary
      // append-only context records, so the live prefix is exactly what a cold replay reconstructs.
      // A cold run (new session, or after a log rewrite) replays the log once and caches it. No
      // store means the same append-only behavior, held only in memory.
      const live = session.liveContext(state.address);
      if (live !== undefined) {
        context = live;
      } else {
        context = state.run.store
          ? await session.openFrameContext(state.address)
          : new ConversationContext({
              store: state.run.store,
              address: state.address,
              onHistoryChange: historyChangeEmitter(state.run.events, state.run.sessionId),
            });
        session.setLiveContext(state.address, context);
      }
      // Capability interception of the caller's input, BEFORE guardrails and before anything is
      // journaled: a rewrite here is what the run (and its replay) sees as the prompt. Guardrails
      // then judge what actually enters history, not what the caller originally sent.
      runStart = await this.applyRunStarts(state, agent.name, toMessages(input), opts?.inputOrigin);
    } catch (error) {
      await this.settleRun(session, state, context as ConversationContext | undefined);
      throw error;
    }
    const messages = runStart.input;
    let inputAccepted = false;
    try {
      // A capability answered it. Nothing is journaled — not the prompt, not a reply — so the
      // session is byte-identical to before the call, and `messages` reflects that. Inside the
      // try so teardown still runs through the one `settleRun` in `finally`.
      if (runStart.handled !== undefined) {
        return {
          status: "skipped",
          finalAgent: agent.name,
          activeAddress: state.address,
          output: runStart.handled.output ?? "",
          messages: [...context.messages],
          usage: emptyUsage(),
        };
      }
      await runInputGuardrails(agent.guardrails.input ?? [], {
        agent,
        input: messages,
        context: createRunContext(state),
      });
      // Append + journal the new user input as the next turn of history, surfacing each via
      // `message.appended` so consumers can rebuild the transcript uniformly (prompts get a
      // signal too, not just assistant/toolResult). These fire before agent.started — the input
      // exists before the agent begins — and the tracing bridge ignores non-assistant messages.
      for (const message of messages) {
        const origin = opts?.inputOrigin ?? (message.role === "user" ? USER_PROMPT_ORIGIN : undefined);
        context.appendMessage(message, origin);
      }
      if (runStart.additionalContext) {
        appendHookContext(context, "beforeRun", runStart.additionalContext);
      }
      inputAccepted = true;
      // No input of its own ⇒ a wake run, whose prompt IS whatever is queued (a background task
      // that settled after its spawning turn ended, a cron fire, a peer message). Let the first
      // iteration drain, or the turn would run with nothing new in front of the model.
      return await new AgentRun(agent, context, state).run({ drainQueuedAtStart: messages.length === 0 });
    } catch (error) {
      // A guardrail tripwire aborts the whole run by throwing (like OpenAI Agents). Emit a
      // clean terminal frame first so streaming consumers don't see the event stream silently
      // truncate; the run still rejects with the enriched GuardrailTripwireError.
      if (isGuardrailTripwireError(error)) {
        recordBlock(state, session.liveContext(state.address) ?? context, error, inputAccepted ? undefined : messages);
      }
      throw error;
    } finally {
      await this.settleRun(session, state, context);
    }
  }

  /** Chain the run input hooks in registration order. */
  private async applyRunStarts(
    state: RunState<TContext>,
    agentName: string,
    input: readonly Message[],
    origin?: PromptOrigin,
  ): Promise<{ input: Message[]; additionalContext?: string; handled?: { output?: string } }> {
    const result = await composeBeforeRun(state.run.capabilities.runStarts)({
      sessionId: state.run.sessionId,
      address: state.address,
      agent: agentName,
      signal: state.signal,
      input,
      origin,
    });
    return { ...result, input: [...(result?.input ?? input)] };
  }

  /**
   * The run teardown invariant shared by execute() and resume(): flush the run's ACTIVE
   * shard — not the entry `context`; a handoff during the run re-points `state.address`
   * at a new shard (session.setLiveContext), and that shard's context is what holds the
   * run's latest unflushed writes — then stop capabilities and surface their diagnostics.
   */
  private async settleRun(session: Session, state: RunState<TContext>, context: ConversationContext | undefined): Promise<void> {
    // Even a failed flush must stop the run components.
    try {
      await (session.liveContext(state.address) ?? context)?.flush();
    } finally {
      try {
        await state.run.capabilities.stop();
        await session.flushEvents();
      } finally {
        this.reportDiagnostics(state);
      }
    }
  }

  private async beginRun(
    session: Session,
    opts: RunOptions<TContext> | undefined,
    interruption?: InterruptionState,
    initialAddress: string = DEFAULT_ADDRESS,
  ): Promise<RunState<TContext>> {
    // Per-run cancel handle, downstream of the caller's (or the session's) signal. Capabilities
    // that abort stop THIS run — the session stays usable for the next prompt — while an
    // upstream abort still tears the run down. `AbortSignal.any` owns the listener lifetime.
    const runController = new AbortController();
    const upstream = opts?.signal ?? session.signal;
    const signal = AbortSignal.any([upstream, runController.signal]);
    const ctx: Omit<RunContext, "injection" | "gates"> = {
      sessionId: session.id,
      signal,
      // Same session controls, except `abort` is scoped to this run rather than the session.
      controls: {
        ...session.controls(),
        abort: (reason) => {
          if (!runController.signal.aborted) runController.abort(abortReason(reason ?? "run aborted by a capability"));
        },
      },
    };
    const frame = interruption?.frames[interruption.rootFrameId];
    const runAddress = frame?.address ?? initialAddress;
    const capabilities = await assembleCapabilities(session.capabilities, ctx);
    try {
      session.registerSessionInjectors(capabilities.injection);
    } catch (error) {
      await capabilities.stop();
      throw error;
    }
    const run: RunShared<TContext> = {
      runId: interruption?.runId ?? newInterruptionId("run"),
      sessionId: session.id,
      session,
      context: opts?.context,
      events: session.events,
      environments: session.environments,
      store: session.store,
      responder: session.responder,
      ...buildExecution(session, opts?.subagentExecutor),
      subagentProvider: opts?.subagentProvider === null ? undefined : opts?.subagentProvider ?? this.config.subagentProvider,
      maxConcurrentSubagents: opts?.maxConcurrentSubagents ?? this.config.maxConcurrentSubagents,
      workflowTool: opts?.workflowTool ?? this.config.workflowTool,
      disabledTools: opts?.disabledTools ?? this.config.disabledTools,
      permission: session.permission,
      capabilities,
      resolveModel: this.config.resolveModel,
      maxStepsPerTurn: this.config.maxStepsPerTurn,
      maxRetriesPerStep: this.config.maxRetriesPerStep,
    };
    const state: RunState<TContext> = {
      run,
      frameId: frame?.frameId ?? newInterruptionId("frame"),
      agentInstanceId: frame?.agentInstanceId ?? "root",
      parentFrameId: undefined,
      address: runAddress,
      parentToolCallId: undefined,
      inheritedModel: undefined,
      signal,
      budget: new ExecutionBudget(frame?.execution.maxTurns ?? opts?.maxTurns ?? this.config.maxTurns ?? 16, frame?.execution),
      steer: session.steer,
      environment: session.environment,
      homeEnvironment: session.environments.rootName,
      reachableEnvironments: undefined,
      answers: frame ? { ...frame.decisions } : undefined,
      inputAnswers: frame?.inputAnswers,
      interruption,
    };
    // Emit any session-tier diagnostics (openSession failures) once, on first run.
    for (const diagnostic of session.drainDiagnostics()) {
      const message = `[capability ${diagnostic.capability}/${diagnostic.phase}] ${diagnostic.message}`;
      emitRunEvent(state, diagnostic.level === "error" ? { type: "error", message } : { type: "warning", message });
    }
    return state;
  }

  private reportDiagnostics(state: RunState<TContext>): void {
    for (const diagnostic of state.run.capabilities.diagnostics) {
      const message = `[capability ${diagnostic.capability}/${diagnostic.phase}] ${diagnostic.message}`;
      emitRunEvent(state, diagnostic.level === "error" ? { type: "error", message } : { type: "warning", message });
    }
  }
}

function recordBlock<TContext>(
  state: RunState<TContext>, activeContext: ConversationContext, error: GuardrailTripwireError, messages?: readonly Message[],
): void {
  error.executionUsage = state.budget.snapshot();
  const blocked = {
    type: "guardrail.blocked",
    stage: error.stage,
    guardrail: error.guardrailName,
    ...(error.agentName !== undefined ? { agent: error.agentName } : {}),
    ...(error.turnId !== undefined ? { turnId: error.turnId } : {}),
    ...(error.step !== undefined ? { step: error.step } : {}),
    ...(error.stepId !== undefined ? { stepId: error.stepId } : {}),
    message: error.message,
  } as const;
  activeContext.record({
    ...blocked,
    ...(error.stage === "input" && messages ? { input: [...messages] } : {}),
  });
  if (state.run.store === undefined) void emitRunEvent(state, blocked);
}

// Pure helpers.

function toMessages(input: AgentInput): Message[] {
  if (typeof input === "string") {
    return [{ role: "user", content: [{ type: "text", text: input }], timestamp: Date.now() }];
  }
  return [...input];
}

async function readWholeShard(store: SessionStore, address: string): Promise<AgentRecord[]> {
  const records: AgentRecord[] = [];
  for await (const record of store.readRecords({ address })) records.push(record);
  return records;
}

/** Bind the callable spawner and its model-facing capabilities together. A
 * delegated worker has no scheduler of its own for detached commands. */
function buildExecution(session: Session, executor: SubagentExecutor | false | undefined): Pick<RunShared<unknown>, "execution" | "background" | "subagentExecutor"> {
  const manager = session.background;
  const child = !!(executor && executor.route?.length);
  const localTasks = !!manager && !manager.remoteOnly;
  const background: BackgroundSpawner | undefined = localTasks ? manager : child ? undefined : manager?.remoteSpawner;
  return {
    background, subagentExecutor: executor,
    execution: {
      localTasks,
      commands: localTasks ? "local" : background?.submitCommand ? "remote" : "foreground",
      subagents: executor === false ? "disabled" : executor ? "managed" : "local",
      backgroundAgents: executor ? !child : localTasks && !!session.store,
    },
  };
}
