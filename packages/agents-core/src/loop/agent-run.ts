import { emptyUsage } from "../llm/usage.ts";
import { TurnProgress, type TurnProgressSnapshot } from "../conversation/turn.ts";
import { isAbortError } from "../conversation/errors.ts";
import type { ConversationContext } from "../conversation/context.ts";
import type { SteerMessage } from "../conversation/steer.ts";
import { isInstructionOrigin } from "../store/origin.ts";
import type { HandoffSignal, ShouldContinueAfterStopHook, TurnResult } from "../conversation/types.ts";
import type { ChatModel } from "../llm/define-model.ts";
import type { AssistantMessage, Usage } from "../protocol/index.ts";
import type { Agent } from "../agent/agent.ts";
import { AgentTurn, type PausedCalls } from "./agent-turn.ts";
import { isGuardrailTripwireError, runInputGuardrails } from "../agent/guardrail.ts";
import { performHandoff } from "./handoff-executor.ts";
import { answerLiveApprovals, pauseRun } from "./pause.ts";
import {
  appendHookContext,
  emitRunEvent,
  finalText,
  hookContext,
  lastAssistant,
  mapTerminalStatus,
  createRunContext,
} from "../agent/run-support.ts";
import type { RunResult, RunState } from "../agent/runner.ts";
import type { RunAgentFn } from "./toolset.ts";

export interface AgentRunOptions {
  /** Continue the turn this message paused, instead of starting a new one. */
  readonly resumeFrom?: AssistantMessage;
  /**
   * Let the FIRST iteration drain queued follow-ups. Set only for a wake run — one started
   * with no input precisely to consume what is already queued (a settled background task, a
   * cron fire). The usual bar against draining on iteration one exists so a follow-up is not
   * merged into the caller's prompt; with no prompt there is nothing to merge into, and
   * refusing to drain would run a turn with no new input at all.
   */
  readonly drainQueuedAtStart?: boolean;
}

/** A paused turn to go on with. */
interface Continuation extends PausedCalls {
  readonly progress: TurnProgress;
}

/**
 * One agent at work until it stops: turn after turn, through handoffs, queued follow-ups and
 * pauses. Create one per run and call `run` once.
 *
 * `Runner.run` opens the session, takes its run lock and starts one for the root agent. A tool that
 * spawns a subagent starts another with a child frame; going back through `Runner.run` would wait
 * forever for the lock its own parent holds. Nothing here is shared between agents, so any number
 * can run side by side. Each turn is an `AgentTurn`, which reads what it needs from here.
 */
export class AgentRun<TContext> {
  /** Who is working and on which conversation. Only `handoff` replaces them, between turns. */
  agent: Agent<TContext>;
  context: ConversationContext;
  readonly state: RunState<TContext>;

  private readonly continuedBy = new Set<ShouldContinueAfterStopHook>();
  /** Only with a driver to start that next run; a bare Runner would strand the message. */
  private readonly userFollowUpsGetOwnRun: boolean;
  private canDrainFollowUps = false;
  /**
   * A wake run has no input of its own: whatever is queued IS its prompt, on either channel.
   * A steer that landed on an idle session interrupts nothing — it is simply the next thing
   * said — so it is appended at the start, ahead of the turn's boundary injections, exactly where
   * a prompt would go. Once only: later steers arrive mid-turn and are drained at step boundaries.
   */
  private drainSteeringAtStart = false;
  /**
   * The queue a wake run was started for, users' follow-ups included. After that first drain,
   * a user's follow-up belongs to the next run, so this run's answer stays its own.
   */
  private wakeDrainPending = false;

  constructor(agent: Agent<TContext>, context: ConversationContext, state: RunState<TContext>) {
    this.agent = agent;
    this.context = context;
    this.state = state;
    this.userFollowUpsGetOwnRun = this.isRoot && state.steer.wakesOnIdle;
  }

  get isRoot(): boolean {
    return this.state.parentFrameId === undefined;
  }

  async run(options: AgentRunOptions = {}): Promise<RunResult> {
    const { state } = this;
    let continuation = options.resumeFrom && this.pausedTurn(options.resumeFrom);
    if (options.drainQueuedAtStart) {
      this.canDrainFollowUps = true;
      this.drainSteeringAtStart = true;
      this.wakeDrainPending = true;
    }
    emitRunEvent(state, { type: "agent.started", agent: this.agent.name, ...(state.parentToolCallId ? { parentToolCallId: state.parentToolCallId } : {}) });
    if (!this.isRoot && !continuation) await this.addSubagentContext();

    while (true) {
      state.signal.throwIfAborted();
      if (!continuation && state.budget.exhausted) return this.finish("max_turns");
      // Every message this run was woken for was refused, so the model has nothing new to answer.
      if (!await this.takeQueued()) return this.finish("skipped");

      if (!continuation) state.budget.startTurn();
      const progress = continuation?.progress ?? this.newProgress(state.run.session.nextTurnId(state.address));
      const { result, model } = await this.takeTurn(progress, continuation);
      this.canDrainFollowUps = true;
      continuation = undefined;

      if (result.stopReason === "interrupt") {
        const pending = result.pending ?? [];
        const suspensions = result.suspensions ?? [];
        try {
          const answers = await answerLiveApprovals(pending, suspensions, state);
          if (answers) {
            state.answers = { ...state.answers, ...answers };
            continuation = { progress, message: lastAssistant(this.context.messages)!, batch: { pending, inputAnswers: state.inputAnswers ?? {} } };
            this.canDrainFollowUps = false;
            continue;
          }
        } catch (error) {
          const ended = this.endFailedTurn(progress, model, error);
          this.accountTurn(progress, false);
          if (ended === "cancelled") return this.finish("aborted");
          throw error;
        }
        return pauseRun(this.agent, this.context, pending, suspensions, state, progress);
      }

      state.answers = undefined;
      state.inputAnswers = undefined;
      state.interruption = undefined;
      emitRunEvent(state, {
        type: "turn.ended",
        turnId: progress.id,
        // A turn can settle on an error without throwing — a model that returns an error stop,
        // an unclaimed context overflow. That is a failed turn, not a completed one, and saying
        // "completed" would be the same silent lie a missing `turn.ended` is.
        reason: result.stopReason === "error" ? "failed" : result.stopReason === "aborted" ? "cancelled" : "completed",
        ...(result.stopReason === "error" ? { error: result.errorMessage ?? lastAssistant(this.context.messages)?.errorMessage } : {}),
        contextWindow: model.contextWindow,
      });
      this.accountTurn(progress, result.stopReason === "end_turn");

      if (result.stopReason === "handoff" && result.handoff) {
        if (await this.handoff(result.handoff)) continue;
        return this.finish("error", `Unknown handoff target "${result.handoff.toolName}".`);
      }

      // Terminal stop reasons.
      if (result.stopReason === "end_turn") {
        // A follow-up that landed during this turn (a cron fired, an extension's follow-up)
        // makes the agent run one more turn to consume it instead of stopping — the boundary
        // drain above injects it. A user's follow-up ends this run instead, and the idle wake
        // starts its own. User steers can't reach here: AgentTurn keeps them in-turn.
        if (this.userFollowUpsGetOwnRun && state.steer.hasUserFollowUps()) return this.finish("completed");
        if (state.steer.hasFollowUps()) continue;
        // A hook that wants another turn loops (re-injecting at the boundary) instead of finishing.
        if (await this.shouldContinueAtBoundary(progress, model)) continue;
      }
      return this.finish(mapTerminalStatus(result.stopReason), result.errorMessage);
    }
  }

  /** Start a subagent, for the tools that spawn one. */
  readonly runSubagent: RunAgentFn<TContext> = (agent, context, state, resumeFrom) =>
    new AgentRun(agent, context, state).run({ resumeFrom });

  // ── turns ──

  private newProgress(turnId: string, saved?: TurnProgressSnapshot): TurnProgress {
    const { state } = this;
    return new TurnProgress(turnId, state.budget, this.agent.maxStepsPerTurn ?? state.run.maxStepsPerTurn, saved);
  }

  private pausedTurn(message: AssistantMessage): Continuation {
    const { state } = this;
    const frame = state.interruption?.frames[state.frameId];
    if (!frame) throw new Error("Missing interrupted frame.");
    return {
      progress: this.newProgress(frame.turnId, frame.execution.progress ?? { steps: 1, recoveries: 0, usage: emptyUsage() }),
      message,
      batch: { pending: frame.pending, inputAnswers: state.inputAnswers ?? {} },
    };
  }

  /** One turn: resolve what it runs on, run it, and account for it. */
  private async takeTurn(progress: TurnProgress, paused: PausedCalls | undefined): Promise<{ result: TurnResult; model: ChatModel }> {
    const { state } = this;
    // The input is already in the transcript. Setup failures belong to this
    // turn too, so a caller cannot mistake the next prompt's answer for its own.
    if (!paused) emitRunEvent(state, { type: "turn.started", turnId: progress.id });
    state.steer.beginTurn(progress.id);
    let model: ChatModel | undefined;
    try {
      model = await this.resolveModel();
      const turn = new AgentTurn(this, model, progress);
      const result = await (paused ? turn.resume(paused) : turn.start());
      return { result, model };
    } catch (error) {
      // The turn we opened above must not end without a `turn.ended` — a streaming consumer
      // would otherwise see the event stream truncate with nothing to say it stopped, and a
      // client waiting on this turn would wait forever. A guardrail tripwire is the one throw
      // that already carries its own terminal frame (`guardrail.blocked`, emitted by the
      // outer handler), so we leave it be; everything else is closed here before it propagates.
      if (!isGuardrailTripwireError(error)) this.endFailedTurn(progress, model, error);
      this.accountTurn(progress, false);
      throw error;
    } finally {
      state.steer.endTurn();
      if (this.isRoot) state.run.session.saveSessionUsage();
    }
  }

  /**
   * Close a turn that threw. An aborted signal is a cancel, not a failure; anything else is a
   * genuine failure and carries its message so a later reader learns why, not just that it stopped.
   */
  private endFailedTurn(progress: TurnProgress, model: ChatModel | undefined, error: unknown): "cancelled" | "failed" {
    const reason = this.state.signal.aborted || isAbortError(error) ? "cancelled" : "failed";
    emitRunEvent(this.state, {
      type: "turn.ended",
      turnId: progress.id,
      reason,
      ...(reason === "failed" ? { error: error instanceof Error ? error.message : String(error) } : {}),
      contextWindow: model?.contextWindow,
    });
    return reason;
  }

  /**
   * The root frame runs on what the session was told to run on, else its agent's model. A child
   * frame runs on the model it declares, else the session's, else its spawner's.
   */
  private async resolveModel(): Promise<ChatModel> {
    const { agent, state } = this;
    const model = this.isRoot
      ? state.run.session.modelSetting ?? agent.model
      : agent.model ?? state.run.session.modelSetting ?? state.inheritedModel;
    if (!model) throw new Error(`Agent "${agent.name}" has no model.`);
    if (typeof model !== "string") return model;
    if (!state.run.resolveModel) {
      throw new Error(`Agent "${agent.name}" uses model id "${model}" but no resolveModel was configured.`);
    }
    return state.run.resolveModel(model);
  }

  private async handoff(signal: HandoffSignal): Promise<boolean> {
    const next = await performHandoff(this.agent, this.context, signal, this.state);
    if (!next) return false;
    this.agent = next.agent;
    this.context = next.context;
    return true;
  }

  private async shouldContinueAtBoundary(progress: TurnProgress, model: ChatModel): Promise<boolean> {
    const { state, context, continuedBy } = this;
    for (const hook of state.run.capabilities.boundaryContinuations) {
      const result = await hook({
        turnId: progress.id,
        stepNumber: progress.steps,
        agent: this.agent.name,
        continuationActive: continuedBy.has(hook),
        lastAssistantMessage: finalText(context.messages),
        address: state.address,
        usage: progress.usage,
        stopReason: "end_turn",
        signal: state.signal,
        model,
        // A child frame shares its parent's capabilities (`deriveChild`), so every
        // continuation hook also sees subagent stops — this is how it tells them apart.
        isRootAgent: this.isRoot,
      });
      if (result?.continue === true) {
        continuedBy.add(hook);
        if (result.reason) appendHookContext(context, "stop", result.reason);
        return true;
      }
    }
    return false;
  }

  private finish(status: "completed" | "max_turns" | "aborted" | "error" | "skipped", errorMessage?: string): RunResult {
    const { agent, state } = this;
    // Snapshot: RunResult.messages must not alias the LIVE context array, or a later turn
    // (or a caller mutating the result) would corrupt the other side.
    const messages = [...this.context.messages];
    const executionUsage = state.budget.snapshot();
    emitRunEvent(state, { type: "agent.ended", agent: agent.name, executionUsage });
    const output = finalText(messages);
    const base = { finalAgent: agent.name, activeAddress: state.address, output, messages, usage: state.budget.usage, executionUsage };
    if (status === "error") {
      return { ...base, status, error: { message: errorMessage ?? lastAssistant(messages)?.errorMessage ?? "The run ended with an error." } };
    }
    return { ...base, status };
  }

  // ── input ──

  private async addSubagentContext(): Promise<void> {
    const { state } = this;
    for (const hook of state.run.capabilities.inputHooks) {
      const result = await hook({
        source: "subagent", sessionId: state.run.sessionId, address: state.address,
        agent: this.agent.name, signal: state.signal, input: [],
      });
      if (result?.additionalContext) appendHookContext(this.context, "subagent", result.additionalContext);
    }
  }

  /**
   * Append what is queued for the turn about to start. False when this run was woken for messages
   * that were all refused.
   *
   * A follow-up belongs after work that has already run. In particular, never drain one
   * on the first iteration (where it would be merged into the initial prompt) or at the
   * start of an interrupted-turn resume. The prior iteration's terminal path decides
   * whether to loop; this next iteration consumes the queued prompts as its new input.
   * Deliberately NOT reset on handoff: the pre-handoff agent's turn already ran, so the
   * target agent's first iteration draining a queued follow-up still honors this rule.
   */
  private async takeQueued(): Promise<boolean> {
    const { steer } = this.state;
    let queued = 0;
    let admitted = 0;
    const append = async (messages: readonly SteerMessage[]): Promise<void> => {
      queued += messages.length;
      admitted += await this.appendQueued(messages);
    };
    if (this.drainSteeringAtStart) {
      this.drainSteeringAtStart = false;
      await append(steer.drainSteering());
    }
    if (this.canDrainFollowUps) {
      await append(this.userFollowUpsGetOwnRun && !this.wakeDrainPending ? steer.drainNonUserFollowUps() : steer.drainFollowUps());
    }
    const wokeForNothing = this.wakeDrainPending && queued > 0 && admitted === 0;
    this.wakeDrainPending = false;
    return !wokeForNothing;
  }

  /** Append what was said to the agent since the last step. Returns how many messages that added. */
  takeSteering(): Promise<number> {
    return this.appendQueued(this.state.steer.drainSteering());
  }

  private async appendQueued(messages: readonly SteerMessage[]): Promise<number> {
    let admitted: readonly Pick<SteerMessage, "message" | "origin">[];
    try {
      admitted = await this.admitQueued(messages);
    } catch (error) {
      // Stopped while an instruction was being checked. The rest of the batch is not part of that:
      // a background result is reported only once, so it goes back for the next run.
      for (const item of messages) if (!isInstructionOrigin(item.origin)) this.state.steer.requeue(item);
      throw error;
    }
    for (const { message, origin } of admitted) this.context.appendMessage(message, origin);
    return admitted.length;
  }

  /**
   * Hold instructions that arrived by queue to the same input guardrails as a prompt. A refused message
   * is dropped and the run carries on: it was one message, not the task the run is doing.
   */
  private async admitQueued(queued: readonly SteerMessage[]): Promise<readonly Pick<SteerMessage, "message" | "origin">[]> {
    const { agent, context, state } = this;
    const guardrails = agent.guardrails.input ?? [];
    const hooks = state.run.capabilities.inputHooks;
    if ((!guardrails.length && !hooks.length) || queued.length === 0) return queued;
    const admitted: Pick<SteerMessage, "message" | "origin">[] = [];
    for (const item of queued) {
      if (!isInstructionOrigin(item.origin)) {
        admitted.push(item);
        continue;
      }
      try {
        const additions: string[] = [];
        let blocked = false;
        for (const hook of hooks) {
          const result = await hook({
            source: "queued", sessionId: state.run.sessionId, address: state.address,
            agent: agent.name, signal: state.signal, input: [item.message], origin: item.origin,
          });
          if (result?.handled) {
            state.steer.discard(item, "guardrail");
            if (result.handled.output) emitRunEvent(state, { type: "warning", message: result.handled.output });
            blocked = true;
            break;
          }
          if (result?.additionalContext) additions.push(result.additionalContext);
        }
        if (blocked) continue;
        await runInputGuardrails(guardrails, { agent, input: [item.message], context: createRunContext(state) });
        admitted.push(item);
        for (const addition of additions) admitted.push(hookContext("queued", addition));
      } catch (error) {
        if (!isGuardrailTripwireError(error)) throw error;
        if (error.usage !== undefined) {
          state.budget.charge(error.usage);
          context.record({ type: "usage.record", usage: error.usage, total: state.budget.usage });
          this.countUsage(error.usage);
        }
        context.record({ type: "guardrail.blocked", stage: error.stage, guardrail: error.guardrailName, message: error.message, input: [item.message] });
        state.steer.discard(item, "guardrail");
      }
    }
    return admitted;
  }

  // ── usage ──

  /**
   * Add to the session's running total (`Session.usage`) and tell the capabilities that keep a
   * count, for a ROOT frame only. A subagent's usage is audited in its own shard but is not the
   * session's.
   */
  countUsage(usage: Usage): void {
    if (!this.isRoot) return;
    this.state.run.session.addSessionUsage(usage);
    for (const account of this.state.run.capabilities.usageAccounting) account(usage);
  }

  /** A turn ended, however it did. Not for a pause: the turn goes on when it is resumed. */
  private accountTurn(progress: TurnProgress, completed: boolean): void {
    if (!this.isRoot) return;
    for (const account of this.state.run.capabilities.turnAccounting) account(progress.usage, completed);
  }
}
