import type { ChatModel } from "../llm/define-model.ts";
import { APIContextOverflowError } from "../llm/errors.ts";
import type { LlmRequest } from "../llm/model.ts";
import type { AgentEventBody } from "../events/events.ts";
import type { ConversationContext } from "../conversation/context.ts";
import { isAbortError } from "../conversation/errors.ts";
import { continuePrompt, MAX_OUTPUT_CONTINUATIONS, OUTPUT_LIMIT_ERROR, toolCallsOf } from "./output-limit.ts";
import { isPaused, runCalls, type ToolBatchResult, type ToolCallInput } from "../tool/execution/tool-call.ts";
import type { TurnProgress } from "../conversation/turn.ts";
import type { BatchResume, LoopHooks, TurnResult } from "../conversation/types.ts";
import type { AutoApprovalUsage } from "../permission/types.ts";
import type { AssistantMessage, Message, ToolCall, ToolSchema, Usage } from "../protocol/index.ts";
import { describeUnknownTool, knownToolSources, prepareToolCatalog, type PreparedToolCatalog } from "../tool/search/catalog.ts";
import type { Tool } from "../tool/types.ts";
import type { Agent } from "../agent/agent.ts";
import type { AgentRun } from "./agent-run.ts";
import { AgentStep, type StepResult } from "./agent-step.ts";
import { buildRunHooks } from "../agent/compose-hooks.ts";
import { ContextReporter } from "../agent/context-report.ts";
import { emitRunEvent, buildFrameEnvironments, injectAtTurnBoundary, resolveModelParams } from "../agent/run-support.ts";
import type { PromptSnapshot } from "../agent/prompt-snapshot.ts";
import { compactedAt, INSTRUCTIONS_INJECTOR, resolveSystemPrompt } from "../agent/system-prompt.ts";
import type { RunState } from "../agent/runner.ts";
import { changedParameters, pinDefinitions } from "./pinned-tools.ts";
import { buildRunTools, type RunToolset } from "./toolset.ts";

/**
 * Cap on `recoverStepError` claims per turn. A claimant that keeps "recovering" without
 * changing the outcome (compaction that shrinks too little, say) would otherwise loop the
 * failed step forever; two attempts cover "compact once, then compact harder" and no more.
 */
const MAX_STEP_RECOVERIES_PER_TURN = 2;

/** What a paused turn still has to finish: the tool calls that `message` asked for. */
export interface PausedCalls {
  readonly message: AssistantMessage;
  readonly batch: BatchResume;
}

/**
 * One turn of an agent: step after step until the model has nothing more to do, or the turn pauses.
 *
 * It reads what it needs from the `AgentRun` it belongs to. Call `start` or `resume`, once. Going
 * on after a pause takes a new object over the same `progress`, because the model, instructions and
 * tools may have changed in between.
 */
export class AgentTurn<TContext> {
  readonly agent: Agent<TContext>;
  readonly context: ConversationContext;
  readonly state: RunState<TContext>;
  readonly model: ChatModel;
  readonly progress: TurnProgress;
  readonly hooks: LoopHooks;
  readonly params: LlmRequest["params"];
  readonly report: ContextReporter<TContext>;
  /** Tool calls get this, not the turn: a tool that calls another one swaps parts of it. */
  readonly toolCallInput: ToolCallInput;
  /** The agent's instructions. A hook may replace them for one step's request, never here. */
  system: string | undefined;
  /** The tools the model was last shown. */
  tools: readonly Tool[] = [];
  /** What `system` came from, and the tool definitions this conversation's requests already carry. */
  private snapshot: PromptSnapshot | undefined;
  private readonly run: AgentRun<TContext>;

  constructor(run: AgentRun<TContext>, model: ChatModel, progress: TurnProgress) {
    const { agent, context, state } = run;
    this.run = run;
    this.agent = agent;
    this.context = context;
    this.state = state;
    this.model = model;
    this.progress = progress;
    this.hooks = buildRunHooks(agent, state, context, () => this.tools, (review) => this.recordReview(review));
    this.params = resolveModelParams(agent.modelSettings, state.run.session.thinkingSetting);
    this.report = new ContextReporter(state, context, model);
    // One table for the authorize hook and the tool calls: a nested call may add to it mid-batch.
    state.answers ??= {};
    this.toolCallInput = {
      turnId: progress.id,
      address: state.address,
      signal: state.signal,
      model,
      environment: state.environment,
      environments: buildFrameEnvironments(state),
      background: state.run.background,
      responder: state.run.responder,
      hostContext: state.run.context,
      hooks: this.hooks,
      dispatchEvent: (event) => this.emit(event),
      logger: state.run.session.logger,
      answers: state.answers,
    };
  }

  get id(): string {
    return this.progress.id;
  }

  get signal(): AbortSignal {
    return this.state.signal;
  }

  get isRoot(): boolean {
    return this.run.isRoot;
  }

  async start(): Promise<TurnResult> {
    this.report.injectionTokens = injectAtTurnBoundary(this.state, this.context);
    return this.perform();
  }

  /** Go on after a pause. The turn's reminders are already in the conversation. */
  async resume(paused: PausedCalls): Promise<TurnResult> {
    return this.perform(paused);
  }

  private async perform(paused?: PausedCalls): Promise<TurnResult> {
    const { progress } = this;
    // A paused turn has unanswered tool calls, so a note about changed instructions waits.
    await this.resolveSystem(paused === undefined);
    progress.begin(paused !== undefined);
    let result: TurnResult;
    try {
      result = await this.advance(paused);
      progress.settle(result.stopReason);
    } catch (error) {
      progress.settle("error");
      throw error;
    }
    this.report.turnEnded();
    return result;
  }

  private async resolveSystem(announce: boolean): Promise<void> {
    const resolved = await resolveSystemPrompt(this.agent, this.state, this.context, this.toolCallInput.environments, announce);
    this.system = resolved.system;
    this.snapshot = resolved.snapshot;
    if (resolved.noteTokens > 0) this.report.injectionTokens = new Map(this.report.injectionTokens).set(INSTRUCTIONS_INJECTOR, resolved.noteTokens);
  }

  private async advance(paused: PausedCalls | undefined): Promise<TurnResult> {
    const { context, progress, run, signal } = this;
    /** Responses in a row that stopped at the output limit. */
    let cutOffs = 0;
    try {
      if (paused) {
        const ended = await this.finishPausedCalls(paused);
        if (ended) return ended;
      }
      while (true) {
        signal.throwIfAborted();
        // Into the live history before the model step, so the model responds to them this turn.
        await run.takeSteering();
        progress.nextStep();
        let step: StepResult;
        try {
          step = await new AgentStep(this).execute();
        } catch (error) {
          // An abort wins over recovery — the outer catch maps it to "aborted".
          if (isAbortError(error) || signal.aborted) throw error;
          if (await this.recover(error)) continue;
          // Unclaimed context overflow settles the turn with "error" instead of rejecting the
          // whole run. The step already kept the failed message as an `overflow_dropped` record.
          if (error instanceof APIContextOverflowError) return this.result("error", { errorMessage: error.message });
          throw error;
        }

        if (step.stopReason === "tool_use") {
          cutOffs = 0;
          continue;
        }
        if (step.stopReason === "max_tokens") {
          if (step.stopTurn === true || cutOffs >= MAX_OUTPUT_CONTINUATIONS) {
            return this.result("error", { errorMessage: OUTPUT_LIMIT_ERROR });
          }
          cutOffs++;
          // Refused tool calls already say what happened. A cut-off text needs to be told.
          if (context.messages.at(-1)?.role === "assistant") {
            const { message, origin } = continuePrompt();
            context.appendMessage(message, origin);
          }
          continue;
        }
        // These two go straight to the AgentRun, whatever is queued.
        if (step.stopReason === "handoff") return this.result("handoff", { handoff: step.handoff });
        if (step.stopReason === "interrupt") {
          return this.result("interrupt", { pending: step.pending, suspensions: step.suspensions });
        }
        // pi `getSteeringMessages` semantics: a user steer that landed DURING this terminal step
        // must be answered in THIS turn, not deferred to a fresh one. The drain at the top only
        // runs before a step, so drain again before stopping. A background settle rides the same
        // channel, so one that landed during the terminal step is answered here too. Follow-ups
        // (cron, a user's queued follow-up) are a separate channel the AgentRun drains at the turn
        // boundary, so they intentionally do NOT keep this turn alive.
        if (await run.takeSteering() > 0) continue;
        return this.result(step.stopReason);
      }
    } catch (error) {
      if (isAbortError(error) || signal.aborted) return this.result("aborted");
      throw error;
    }
  }

  private result(stopReason: TurnResult["stopReason"], detail: Partial<TurnResult> = {}): TurnResult {
    return { ...detail, stopReason, steps: this.progress.steps, usage: this.progress.usage };
  }

  /** Re-run the interrupted batch with its answers. Returns how the turn ended, if that ends it. */
  private async finishPausedCalls({ message, batch: resume }: PausedCalls): Promise<TurnResult | undefined> {
    const { context, state } = this;
    const catalog = prepareToolCatalog(context, await this.readTools(), { announce: false });
    this.tools = catalog.tools;
    const completed = completedToolCallIds(context.messages, message);
    const calls = toolCallsOf(message).filter((call) => !completed.has(call.id));
    const batch = await this.runTools(calls, catalog, resume);
    if (isPaused(batch)) return this.result("interrupt", { pending: batch.pending, suspensions: batch.suspensions });
    // Answers authorize this batch only. A later step can reuse the same provider call id.
    if (state.answers) for (const id of Object.keys(state.answers)) delete state.answers[id];
    if (batch.handoff) return this.result("handoff", { handoff: batch.handoff });
    return batch.stopTurn ? this.result("end_turn") : undefined;
  }

  /** Let a hook claim a failed step, for the turn to try it again. */
  private async recover(error: unknown): Promise<boolean> {
    const { hooks, progress } = this;
    if (!hooks.recoverStepError || progress.recoveries >= MAX_STEP_RECOVERIES_PER_TURN) return false;
    const recovery = await hooks.recoverStepError({
      turnId: this.id,
      stepNumber: progress.steps,
      address: this.state.address,
      signal: this.signal,
      model: this.model,
      messages: this.context.messages,
      context: this.context,
      system: this.system,
      error,
      attempt: progress.recoveries + 1,
    });
    if (recovery?.recovered !== true) return false;
    // A recovered step re-runs under the same number: it never produced an outcome, so it must
    // not consume the turn's step budget.
    progress.recoverStep();
    this.emit({
      type: "turn.step.retrying",
      turnId: this.id,
      step: progress.steps + 1,
      attempt: progress.recoveries,
      maxAttempts: MAX_STEP_RECOVERIES_PER_TURN,
      delayMs: 0,
      reason: error instanceof Error ? error.message : String(error),
    });
    return true;
  }

  // ── what a step asks of its turn ──

  /** A compaction since the prompt was resolved begins a new prefix, which takes up changed instructions. */
  async refreshSystem(): Promise<void> {
    if (compactedAt(this.context) !== this.snapshot?.compactedAt) await this.resolveSystem(true);
  }

  /** The agent's tools as they stand now: a connection completed mid-turn is seen at the next step. */
  readTools(): Promise<RunToolset> {
    const known = this.model.supportsDeferredTools ? knownToolSources(this.context).values() : [];
    return buildRunTools(this.agent, this.state, this.run.runSubagent, this.model, this.snapshot?.tools, known);
  }

  /** The definitions to send for `live`: the ones already sent stay as they were. */
  async pinTools(live: readonly ToolSchema[]): Promise<readonly ToolSchema[]> {
    const { address, run } = this.state;
    const snapshot = this.snapshot!;
    const tools = pinDefinitions(snapshot.tools, live);
    if (tools === snapshot.tools) return tools;
    this.snapshot = { ...snapshot, tools };
    await run.session.promptSnapshots.save(address, this.snapshot);
    return tools;
  }

  /** Run tool calls against the tools the model was shown, and put the results in the history. */
  async runTools(calls: readonly ToolCall[], catalog: PreparedToolCatalog, resume?: BatchResume): Promise<ToolBatchResult> {
    const { progress } = this;
    progress.startTools();
    const batch = await runCalls({
      input: this.toolCallInput,
      stepNumber: progress.steps,
      tools: new Map(catalog.tools.map((tool) => [tool.schema.name, tool])),
      describeUnknownTool: (name) => describeUnknownTool(catalog, name),
      onToolCall: () => progress.budget.count("toolCalls"),
      resume,
    }, calls);
    // The journal broadcasts `message.appended` for each (see ConversationContext.onHistoryChange),
    // parallel to — not replacing — the `tool.result` runtime event from the tool-call layer.
    for (const result of batch.results) {
      const hint = result.isError ? changedParameters(this.snapshot?.tools, catalog.tools, result.toolName) : undefined;
      this.context.appendMessage(hint === undefined ? result : { ...result, content: [...result.content, { type: "text", text: hint }] });
    }
    this.signal.throwIfAborted();
    return batch;
  }

  emit(event: AgentEventBody): void | Promise<void> {
    return emitRunEvent(this.state, event);
  }

  recordUsage(usage: Usage, review?: AutoApprovalUsage): void {
    const { context, progress, state } = this;
    progress.recordUsage(usage);
    context.record({
      type: "usage.record", model: review?.model ?? this.model.id, usage, total: state.budget.usage,
      ...(review ? { source: "review", stage: review.stage, requestId: review.requestId, responseId: review.responseId } as const : {}),
    });
    this.run.countUsage(usage);
    if (state.run.store === undefined) this.emit({ type: "usage.updated", usage: state.budget.usage });
  }

  /** `auto` permission mode asks a model to review tool calls; that spend belongs to the turn. */
  private recordReview(review: AutoApprovalUsage): void {
    this.state.budget.recordReview(review.usage);
    if (review.usage) this.recordUsage(review.usage, review);
  }
}

/** Tool results already journaled after the anchored assistant are stable sibling completions. */
function completedToolCallIds(messages: readonly Message[], assistant: AssistantMessage): Set<string> {
  const completed = new Set<string>();
  const index = messages.lastIndexOf(assistant);
  if (index < 0) return completed;
  for (let i = index + 1; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role === "assistant") break;
    if (message.role === "toolResult") completed.add(message.toolCallId);
  }
  return completed;
}
