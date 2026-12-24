import { APIContextOverflowError, isContextOverflowResponse } from "../llm/errors.ts";
import type { LlmRequest } from "../llm/model.ts";
import { streamWithRetry } from "../llm/retry.ts";
import type { ToolCallSuspension } from "../conversation/interruption.ts";
import { answerText, CUT_OFF_CALL_RESULT, toolCallsOf } from "./output-limit.ts";
import { isPaused, refuseCalls } from "../tool/execution/tool-call.ts";
import type { HandoffSignal, OutputGuardrailMonitor, PendingInterrupt, StepHookContext, StepStopReason } from "../conversation/types.ts";
import type { AssistantMessage, AssistantMessageEvent, Usage } from "../protocol/index.ts";
import { prepareToolCatalog, withToolLoads, type PreparedToolCatalog } from "../tool/search/catalog.ts";
import type { AgentTurn } from "./agent-turn.ts";
import { announceAgentTypes } from "../agent/type-catalog.ts";
import { createOutputGuardrailMonitor } from "../agent/guardrail.ts";
import { createRunContext } from "../agent/run-support.ts";

export interface StepResult {
  readonly usage: Usage;
  readonly stopReason: StepStopReason;
  readonly pending?: readonly PendingInterrupt[];
  readonly suspensions?: readonly ToolCallSuspension[];
  readonly handoff?: HandoffSignal;
  /** Something asked for the turn to end with this step. */
  readonly stopTurn?: boolean;
}

interface PreparedRequest {
  readonly request: LlmRequest;
  /** The tools behind the request: what its answer may call. */
  readonly catalog: PreparedToolCatalog;
  readonly system: string | undefined;
}

/** One model call and the tool calls it asked for. Create one per step and call `execute` once. */
export class AgentStep<TContext> {
  private readonly turn: AgentTurn<TContext>;
  private readonly number: number;
  private readonly id: string;

  constructor(turn: AgentTurn<TContext>) {
    this.turn = turn;
    this.number = turn.progress.steps;
    this.id = `${turn.id}.${this.number}`;
  }

  async execute(): Promise<StepResult> {
    const { turn } = this;
    const { context } = turn;
    const { request, catalog, system } = await this.prepareRequest();
    const { message, stopReason } = await this.callModel(request);
    const { usage } = message;

    turn.emit({ type: "turn.step.completed", turnId: turn.id, step: this.number, stepId: this.id, usage, finishReason: stopReason });
    // Enters live history, journaled to the log — and the journal is what broadcasts
    // `message.appended` (see ConversationContext.onHistoryChange), so there is no paired
    // emit here to forget.
    context.appendMessage(message);
    if (stopReason !== "error" && stopReason !== "aborted") {
      context.recordContextUsage(turn.model, usage);
      turn.report.responseReceived();
    }

    let outcome = stopReason;
    let handoff: HandoffSignal | undefined;
    if (stopReason === "max_tokens") {
      for (const result of refuseCalls(turn.toolCallInput, toolCallsOf(message), CUT_OFF_CALL_RESULT)) context.appendMessage(result);
    }
    if (stopReason === "tool_use") {
      const batch = await turn.runTools(toolCallsOf(message), catalog);
      if (isPaused(batch)) return { usage, stopReason: "interrupt", pending: batch.pending, suspensions: batch.suspensions };
      if (batch.stopTurn) outcome = "end_turn";
      // A handoff ends this agent's turn; the AgentRun switches the active agent.
      if (batch.handoff) {
        outcome = "handoff";
        handoff = batch.handoff;
      }
    }
    turn.signal.throwIfAborted();

    const stopTurn = await this.afterStep(usage, outcome, system);
    return {
      usage,
      stopReason: stopTurn && outcome === "tool_use" ? "end_turn" : outcome,
      handoff,
      ...(stopTurn ? { stopTurn: true } : {}),
    };
  }

  private get hookContext(): StepHookContext {
    const { turn } = this;
    return { turnId: turn.id, stepNumber: this.number, address: turn.state.address, signal: turn.signal, model: turn.model };
  }

  /** Build the request, after compaction and every hook that rewrites it. */
  private async prepareRequest(): Promise<PreparedRequest> {
    const { turn } = this;
    const { context, hooks, signal, state } = turn;
    // For this request only: the next step starts from the agent's own instructions again
    // rather than accumulating rewrites.
    await turn.refreshSystem();
    let system = turn.system;
    if (hooks.beforeStep) {
      const before = await hooks.beforeStep({ ...this.hookContext, messages: context.messages, context, system });
      if (before?.block === true) throw new Error(before.reason ?? `step ${this.number} was blocked`);
      if (before?.system !== undefined) system = before.system;
      // The hook may have compacted. A prompt it rewrote stands for this step.
      else {
        await turn.refreshSystem();
        system = turn.system;
      }
    }
    signal.throwIfAborted();

    // Compaction runs in beforeStep. Recompute afterwards so full compaction
    // unloads removed load points immediately, while a SearchTool result from the
    // preceding step activates its schemas for this request.
    const snapshot = await turn.readTools();
    signal.throwIfAborted();
    if (snapshot.agentTypes) announceAgentTypes(context, snapshot.agentTypes);
    const catalog = prepareToolCatalog(context, snapshot);
    for (const warning of catalog.warnings) state.run.session.logger?.log("warn", warning);
    turn.tools = catalog.tools;
    // Same bytes as the last request wherever possible, or the provider's cache is lost.
    const schemas = await turn.pinTools(catalog.requestTools);
    signal.throwIfAborted();
    let request: LlmRequest = {
      systemPrompt: system,
      messages: catalog.deferEnabled
        ? withToolLoads(context, new Set(schemas.map((schema) => schema.name)))
        : context.messages,
      tools: schemas.length > 0 ? schemas : undefined,
      ...(turn.params ? { params: turn.params } : {}),
      // Identifies the conversation line to the provider, so that requests with the same prefix
      // land on the same cache (Anthropic `x-session-affinity`, OpenAI `prompt_cache_key`). Each
      // address carries its own prefix, hence not per session. Seeded here rather than merged, so
      // an extension returning its own `providerOptions` from `beforeModelRequest` stays in control.
      providerOptions: { sessionId: `${state.run.sessionId}:${state.address}` },
    };
    if (hooks.beforeModelRequest) {
      const before = await hooks.beforeModelRequest({ ...this.hookContext, request, context });
      if (before?.block === true) throw new Error(before.reason ?? `model request for step ${this.number} was blocked`);
      if (before?.request !== undefined) request = before.request;
    }
    signal.throwIfAborted();
    context.recordRequest(turn.model, request, catalog.deferEnabled);
    turn.report.requestPrepared(request);
    return { request, catalog, system };
  }

  /** Stream the answer, bill it, and hold it back until the output guardrails let it through. */
  private async callModel(request: LlmRequest): Promise<{ message: AssistantMessage; stopReason: StepStopReason }> {
    const { turn } = this;
    const { context, model, progress } = turn;
    const guardrail = this.monitorOutput();
    turn.emit({ type: "turn.step.started", turnId: turn.id, step: this.number, stepId: this.id });
    // The final request, after both hooks — the only place the system prompt reaches the stream.
    // `messages` is snapshotted: `request.messages` may alias the live context array, which this
    // very step appends to below.
    turn.emit({
      type: "model.request",
      turnId: turn.id,
      step: this.number,
      stepId: this.id,
      ...(request.systemPrompt !== undefined ? { system: request.systemPrompt } : {}),
      messages: [...request.messages],
      toolNames: (request.tools ?? []).map((tool) => tool.name),
      ...(request.params !== undefined ? { params: request.params } : {}),
    });
    try {
      const answer = await streamWithRetry({
        onAttempt: () => progress.budget.count("modelCalls"),
        model,
        request,
        call: { signal: guardrail?.signal ?? turn.signal },
        logger: turn.state.run.session.logger,
        maxRetries: turn.state.run.maxRetriesPerStep,
        // Optimistic policy: surface the delta first, then let the monitor inspect it in the
        // background. A tripwire aborts `call.signal`; the final message is held below.
        onEvent: (event) => {
          this.emitStreamEvent(event);
          if (event.type === "text_delta") guardrail?.observeTextDelta(event.delta);
        },
        onRetrying: ({ attempt, maxAttempts, delayMs, reason }) =>
          turn.emit({ type: "turn.step.retrying", turnId: turn.id, step: this.number, attempt, maxAttempts, delayMs, reason }),
        onReset: ({ discardedAttempt, nextAttempt, reason }) => {
          guardrail?.reset();
          turn.emit({ type: "turn.step.reset", turnId: turn.id, step: this.number, stepId: this.id, discardedAttempt, nextAttempt, reason });
        },
        // A dropped failed attempt is a transcript record, not an event (#8) — replay must not resurrect it.
        onDropPartial: (failed) => context.audit({ type: "custom", name: "dropped_partial", data: failed }),
      });
      const message = await this.afterModelResponse(request, answer.message);
      const stopReason = mapModelStopReason(answer.stopReason);

      // A context overflow is not a step outcome: journaling the error message would feed the
      // already-oversized history PLUS a garbage assistant message to every later request. Keep
      // the failed message as a transcript record (same discipline as dropped_partial — replay
      // must not resurrect it) and surface an exception so the turn can consult
      // `recoverStepError` (compaction claims it, and the step re-runs on the compacted context).
      // The adapter reduced the transport error to a message string, hence the synthetic status
      // code 0.
      if (isContextOverflowResponse(message, model.contextWindow)) {
        context.audit({ type: "custom", name: "overflow_dropped", data: message });
        throw new APIContextOverflowError(0, message.errorMessage ?? "context overflow", null);
      }

      // Billed even when an output guardrail then rejects the message.
      turn.recordUsage(message.usage);
      // A cut-off answer reaches the caller too, and a continued one is judged as a whole.
      const isAnswer = stopReason === "end_turn" || stopReason === "max_tokens";
      await guardrail?.finish(answerText([...context.messages, message]), isAnswer, message.usage);
      return { message, stopReason };
    } catch (error) {
      // A tripwire is what aborted the stream: its error is the one to report.
      await guardrail?.settle();
      throw error;
    } finally {
      guardrail?.dispose();
    }
  }

  private monitorOutput(): OutputGuardrailMonitor | undefined {
    const { agent, id, signal, state } = this.turn;
    const guardrails = agent.guardrails.output ?? [];
    if (guardrails.length === 0) return undefined;
    return createOutputGuardrailMonitor(guardrails, agent, createRunContext(state), { turnId: id, step: this.number, stepId: this.id, signal });
  }

  private async afterModelResponse(request: LlmRequest, answer: AssistantMessage): Promise<AssistantMessage> {
    // Transforms can replace content or mutate their input, including its nested cost object.
    // Every consumer (ledger, guardrails, events and replay) sees the provider's original bill.
    const usage: Usage = { ...answer.usage, cost: { ...answer.usage.cost } };
    let message = answer;
    try {
      message = await this.turn.hooks.afterModelResponse?.({
        ...this.hookContext, request, response: answer, context: this.turn.context,
      }) ?? answer;
    } catch {
      // The provider response already exists. Observer/transform failures are isolated.
    }
    return { ...message, usage };
  }

  /** Whether a hook wants the turn to end here. */
  private async afterStep(usage: Usage, stopReason: StepStopReason, system: string | undefined): Promise<boolean> {
    const { context, hooks, isRoot } = this.turn;
    try {
      const after = await hooks.afterStep?.({
        ...this.hookContext, usage, stopReason, messages: context.messages, context, system, isRootAgent: isRoot,
      });
      return after?.stopTurn === true;
    } catch {
      // The step is already sealed; observer hooks cannot change the result.
      return false;
    }
  }

  /** Decompose an `AssistantMessageEvent` into the framework's own events. */
  private emitStreamEvent(event: AssistantMessageEvent): void {
    const { turn, number: step } = this;
    const turnId = turn.id;
    switch (event.type) {
      case "text_delta":
        turn.emit({ type: "assistant.delta", turnId, delta: event.delta });
        break;
      case "text_end":
        turn.emit({ type: "content.part", turnId, step, part: { type: "text", text: event.content } });
        break;
      case "thinking_delta":
        turn.emit({ type: "thinking.delta", turnId, delta: event.delta });
        break;
      case "thinking_end":
        turn.emit({ type: "content.part", turnId, step, part: { type: "thinking", thinking: event.content } });
        break;
      case "toolcall_start": {
        const call = toolCallAt(event.partial, event.contentIndex);
        if (call) turn.emit({ type: "tool.call.delta", turnId, toolCallId: call.id, toolName: call.name, argumentsPart: "" });
        break;
      }
      case "toolcall_delta": {
        const call = toolCallAt(event.partial, event.contentIndex);
        if (call) turn.emit({ type: "tool.call.delta", turnId, toolCallId: call.id, argumentsPart: event.delta });
        break;
      }
      // `start`/`text_start`/`thinking_start`/`toolcall_end`/`done`/`error`: no live event —
      // step boundaries and the final message are surfaced by turn.step.* and message.appended.
      default:
        break;
    }
  }
}

/** The tool call sitting at `contentIndex` of an assistant message snapshot, if any. */
function toolCallAt(message: AssistantMessage, contentIndex: number): { id: string; name: string } | undefined {
  const part = message.content?.[contentIndex];
  return part?.type === "toolCall" ? part : undefined;
}

/**
 * pi's stop reason → ours. Exhaustive on purpose: when pi adds a reason, this stops compiling
 * rather than silently falling through to a wrong outcome.
 *
 * `pending` and `deferred` both arrive as terminal reasons we cannot honor, and both fail
 * closed to `error`:
 *
 * - `pending` marks a PARTIAL streaming message. Seeing it as terminal means the stream ended
 *   mid-message; treating it as `end_turn` would present a truncated answer as complete.
 * - `deferred` means the provider parked the request behind a `DeferredHandle` to be polled
 *   later. We never request that mode and have no polling path, so the message carries no
 *   content — an `end_turn` here would look like the model answered with silence.
 */
function mapModelStopReason(reason: AssistantMessage["stopReason"]): StepStopReason {
  switch (reason) {
    case "stop":
      return "end_turn";
    case "length":
      return "max_tokens";
    case "toolUse":
      return "tool_use";
    case "error":
      return "error";
    case "aborted":
      return "aborted";
    case "pending":
    case "deferred":
      return "error";
  }
}
