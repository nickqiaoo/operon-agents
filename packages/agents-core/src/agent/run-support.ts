/**
 * Runtime-frame support: the free functions every engine collaborator (the turn loop,
 * the handoff executor, the durable pause, the toolset, the hook builder) shares. They
 * take the frame (`RunState`) or plain messages as input and hold no state of their own,
 * so collaborators import THESE instead of reaching back into the run loop. Only TYPES are
 * imported from `runner.ts`, so there is no value-level import cycle.
 */
import { answerText } from "../loop/output-limit.ts";
import type { AssistantMessage, Message } from "../protocol/index.ts";
import type { ModelSettings, ThinkingLevel } from "../llm/model.ts";
import type { AgentEventBody, AgentEventInput, EventSink } from "../events/index.ts";
import { ExecutionBudget } from "../conversation/turn.ts";
import { newInterruptionId } from "../conversation/interruption.ts";
import type { ConversationContext, HistoryChangeListener } from "../conversation/context.ts";
import { customMessage, DEFAULT_ADDRESS } from "../store/store.ts";
import { systemReminder } from "../capabilities/injection.ts";
import { estimateTokens } from "../llm/tokens.ts";
import type { Agent, AgentRunContext } from "./agent.ts";
import { SteerBus, type SteerMessage } from "../conversation/steer.ts";
import type { DeriveOptions, RunState } from "./runner.ts";
import type { TurnStopReason } from "../conversation/types.ts";
import { frameEnvironmentsOf, renderEnvironmentSection, type FrameEnvironments } from "../tool/environment-table.ts";

/**
 * This frame's flat directory id — what peers address it by.
 *
 * A child frame always carries `parentFrameId` (set unconditionally by `deriveChild`), so its
 * absence identifies the root frame. The root IS the session for addressing purposes; every
 * child is its own agent instance. Deliberately derived rather than stored: one less field to
 * keep in sync across derive/resume, and no magic `"root"` string comparison.
 */
export function selfAgentId<TContext>(state: RunState<TContext>): string {
  return state.parentFrameId === undefined ? state.run.sessionId : state.agentInstanceId;
}

/** Stamp the frame envelope (address/sessionId) onto an event body and emit it. */
export function emitRunEvent<TContext>(state: RunState<TContext>, body: AgentEventBody): void | Promise<void> {
  const event = { ...body, address: state.address, sessionId: state.run.sessionId } as AgentEventInput;
  return state.run.events.emit(event);
}

/**
 * The single translation from a journaled history record to its event. Hand this to a
 * `ConversationContext` as `onHistoryChange` and every history mutation broadcasts itself —
 * no call site has to remember to emit next to its mutation, which is the mistake that
 * silently dropped `replaceHistory` from the stream entirely.
 *
 * The address comes from the RECORD, not from the frame: it names the shard the message
 * actually landed in, which is what a consumer routing by address needs. (These coincide for
 * every frame today; a handoff opening a fresh shard is where they would not.)
 *
 * Exhaustive over history-bearing record types, so adding a fourth one fails compilation here
 * rather than silently skipping the stream.
 */
export function historyChangeEmitter(events: EventSink, sessionId: string): HistoryChangeListener {
  return (record) => {
    const address = record.address ?? DEFAULT_ADDRESS;
    switch (record.type) {
      case "context.append_message":
        void events.emit({ type: "message.appended", message: record.message, origin: record.origin, address, sessionId });
        return;
      case "custom_message":
        void events.emit({
          type: "message.appended",
          message: customMessage(record.content, record.time),
          origin: record.origin,
          address,
          sessionId,
        });
        return;
      case "context.replace":
        void events.emit({ type: "history.replaced", messages: record.messages, origins: record.origins, address, sessionId });
        return;
      case "context.apply_compaction":
        void events.emit({
          type: "history.compacted",
          cutoff: record.compactedCount,
          summary: record.summary,
          summaryTimestamp: record.summaryTimestamp,
          ...(record.retained !== undefined ? { retained: record.retained } : {}),
          ...(record.loadedTools !== undefined ? { loadedTools: record.loadedTools } : {}),
          address,
          sessionId,
        });
        return;
      default:
        // Audit / bookkeeping records (usage, approvals, config, custom, …) carry no history
        // change. They are journaled through the same door but have their own events already.
        return;
    }
  };
}

/**
 * Fold the agent profile's static `modelSettings` and the session's runtime overrides into the
 * params one request carries.
 *
 * The session's live thinking level wins over the agent's common reasoning setting.
 * ChatModel translates the result for the active API, then applies explicit native
 * fields and the request's flat extension overrides.
 *
 * Returns `undefined` when nothing is set, so requests from agents with no `modelSettings`
 * stay exactly as they were.
 */
export function resolveModelParams(
  settings: ModelSettings | undefined,
  sessionThinking: ThinkingLevel | "off" | undefined,
): ModelSettings | undefined {
  // Session configuration uses "off" to clear the agent's preference. pi represents
  // this with an absent reasoning field, especially on budget-based providers.
  const { reasoning: configured, ...rest } = settings ?? {};
  const reasoning = sessionThinking ?? configured;
  const params = reasoning === undefined || reasoning === "off" ? rest : { ...rest, reasoning };
  return Object.keys(params).length > 0 ? params : undefined;
}

/** The run context handed to agent-facing callbacks (instructions/guardrails/onHandoff). */
export function createRunContext<TContext>(state: RunState<TContext>): AgentRunContext<TContext> {
  return {
    sessionId: state.run.sessionId,
    address: state.address,
    signal: state.signal,
    context: state.run.context,
    environment: state.environment,
    resolveSystemPromptContext: () => state.run.session.resolveSystemPromptContext(state.environment),
  };
}

/**
 * Fork a child frame for a spawned sub-agent. It shares its parent's `run` and starts from the
 * parent's signal and environment unless overridden; address, budget, inbox and answers are its
 * own. This is the single place child frames are minted — the subagent, Agent, and Workflow tools
 * all go through it.
 */
export function deriveChild<TContext>(
  parent: RunState<TContext>,
  opts: DeriveOptions,
  spawner: Pick<Agent<TContext>, "model">,
): RunState<TContext> {
  const frame = opts.resumeFrame;
  return {
    run: parent.run,
    frameId: frame?.frameId ?? newInterruptionId("frame"),
    agentInstanceId: frame?.agentInstanceId ?? opts.agentInstanceId ?? addressTail(opts.address),
    parentFrameId: parent.frameId,
    address: frame?.address ?? opts.address,
    parentToolCallId: opts.parentToolCallId,
    inheritedModel: spawner.model ?? parent.inheritedModel,
    signal: opts.signal ?? parent.signal,
    budget: new ExecutionBudget(frame?.execution.maxTurns ?? parent.budget.maxTurns, frame?.execution),
    // Its own inbox: two frames draining one queue take each other's messages, and a bus tracks a
    // single active turn. `runChildFrame` makes it reachable while the frame runs.
    steer: new SteerBus(),
    environment: opts.environment ?? parent.environment,
    homeEnvironment: opts.homeEnvironment ?? parent.homeEnvironment,
    reachableEnvironments: opts.reachableEnvironments ?? parent.reachableEnvironments,
    answers: frame ? { ...frame.decisions } : undefined,
    inputAnswers: frame?.inputAnswers,
    // The whole paused tree: this frame looks up its own children in it.
    interruption: parent.interruption,
  };
}

/**
 * The environments this frame can address, including the home of a single-environment session.
 */
export function buildFrameEnvironments<TContext>(state: RunState<TContext>): FrameEnvironments | undefined {
  const table = state.run.environments;
  if (table === undefined) return undefined;
  return frameEnvironmentsOf(table, state.homeEnvironment ?? table.rootName, state.environment, state.reachableEnvironments);
}

/** Append the frame's environment list to its system prompt (multi-environment frames only). */
export function withEnvironmentSection(system: string | undefined, frame: FrameEnvironments | undefined): string | undefined {
  if (frame === undefined || frame.reachable.size <= 1) return system;
  const section = renderEnvironmentSection(frame);
  return system === undefined || system.length === 0 ? section : `${system}\n\n${section}`;
}

/** Runs the turn-boundary injectors, appending their reminders to `context`, and returns each
 *  injector's token estimate so the context breakdown can break the framing out of `messages`. */
export function injectAtTurnBoundary<TContext>(state: RunState<TContext>, context: ConversationContext): Map<string, number> {
  const injectionTokens = new Map<string, number>();
  state.run.capabilities.injection.runAtTurnBoundary(
    {
      history: context.messages,
      sessionId: state.run.sessionId,
      address: state.address,
      originOf: (message) => context.originOf(message),
    },
    (result, injectorId) => {
      const text = systemReminder(result.text);
      const message: Message = { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
      injectionTokens.set(injectorId, (injectionTokens.get(injectorId) ?? 0) + estimateTokens(text));
      const origin = {
        kind: "injection" as const,
        injectorId,
        variant: result.variant ?? injectorId,
      };
      // `message.appended` fires for EVERY journaled history message (its documented
      // contract). This call site once broke that by appending without emitting; it can no
      // longer, because the journal itself broadcasts (`historyChangeEmitter`).
      context.appendMessage(message, origin);
    },
  );
  return injectionTokens;
}

// ── Pure message helpers ─────────────────────────────────────────────────────────────────

export function lastAssistant(messages: readonly Message[]): AssistantMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "assistant") return m;
  }
  return undefined;
}

export function finalText(messages: readonly Message[]): string {
  return answerText(messages);
}

export function mapTerminalStatus(stop: TurnStopReason): "completed" | "aborted" | "error" {
  switch (stop) {
    case "end_turn":
      return "completed";
    case "aborted":
      return "aborted";
    case "error":
      return "error";
    case "max_tokens":
    case "handoff":
    case "interrupt":
      // Unreachable: the turn or the Runner handles these before this maps; kept exhaustive.
      return "error";
  }
}

export function addressTail(address: string): string {
  const parts = address.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? "agent";
}

/** What a hook adds to the conversation, as an injected message. */
export function hookContext(variant: string, text: string): Pick<SteerMessage, "message" | "origin"> {
  return {
    message: { role: "user", content: [{ type: "text", text: `<system-reminder>\n${text}\n</system-reminder>` }], timestamp: Date.now() },
    origin: { kind: "injection", injectorId: "hooks", variant },
  };
}

export function appendHookContext(context: ConversationContext, variant: string, text: string): void {
  const { message, origin } = hookContext(variant, text);
  context.appendMessage(message, origin);
}
