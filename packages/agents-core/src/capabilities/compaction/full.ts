import { isInstructionOrigin } from "../../store/origin.ts";
import type { AssistantMessage, Message, TextContent } from "../../protocol/index.ts";
import type { ChatModel } from "../../llm/define-model.ts";
import { isContextOverflowResponse } from "../../llm/errors.ts";
import type { LlmRequest, ModelSettings } from "../../llm/model.ts";
import { completeWithRetry, DEFAULT_MAX_RETRIES_PER_STEP } from "../../llm/retry.ts";
import { type Logger, logDataPolicy, noopLogger } from "../../logging/index.ts";
import { type ConversationContext, summaryMessage } from "../../conversation/context.ts";
import type { InjectionManager } from "../injection.ts";
import type { CompactionGate } from "../capability.ts";
import { systemReminder } from "../injection.ts";
import { composeCompactionGates } from "./gates.ts";
import { compactionInstruction } from "./instruction.ts";
import { estimateTokensForMessage, estimateTokensForMessages } from "../../llm/tokens.ts";
import { canSplitAfter, type CompactionStrategy } from "./strategy.ts";
import { withToolLoads } from "../../tool/search/loaded.ts";
import type { AgentEventBody } from "../../events/index.ts";

/** How often the kept tail may grow to make the summary request smaller. */
const MAX_TAIL_REDUCTIONS = 2;
/** After that the oldest messages are left out, keeping these shares of what did not fit. */
const OMISSION_RATIOS = [0.7, 0.5, 0.35] as const;

export interface FullCompactionDeps {
  readonly messages: readonly Message[];
  readonly model: ChatModel;
  readonly system?: string;
  readonly signal: AbortSignal;
  readonly strategy: CompactionStrategy;
  readonly customInstruction?: string;
  readonly trigger?: string;
  readonly sessionId: string;
  readonly injection?: InjectionManager;
  readonly context: ConversationContext;
  readonly address: string;
  readonly emit?: (event: AgentEventBody) => void;
  readonly logger?: Logger;
  /** Capability gates to consult before compacting. See `CapabilityGates`. */
  readonly gates?: readonly CompactionGate[];
}

// Retain whole, text-only prompts from the removed prefix. Preserve the opening
// request even if it exceeds the 2k head allowance, then the newest requests in order.
// Never fill the next compaction window or spend more than half the savings.
function retainedPrompts(deps: FullCompactionDeps, count: number, savings: number, baseTokens: number): number[] {
  const { strategy, messages, context } = deps;
  let remaining = Math.floor(Math.min(
    20_000, strategy.effectiveWindow * 0.1, strategy.compactThreshold - baseTokens - 1, savings / 2,
  ));
  if (remaining <= 0) return [];
  const candidates: { index: number; tokens: number }[] = [];
  for (let index = 0; index < count; index++) {
    const message = messages[index]!;
    if (message.role !== "user" || !isInstructionOrigin(context.originOf(message))) continue;
    if (typeof message.content !== "string" && !message.content.every((part) => part.type === "text")) continue;
    candidates.push({ index, tokens: estimateTokensForMessage(message) });
  }
  const selected = new Set<number>();
  let head = Math.min(2_000, Math.floor(remaining / 2));
  for (const { index, tokens } of candidates) {
    if (tokens > remaining || (selected.size > 0 && tokens > head)) break;
    selected.add(index);
    remaining -= tokens;
    head -= tokens;
  }
  for (const { index, tokens } of candidates.reverse()) {
    if (selected.has(index) || tokens > remaining) continue;
    selected.add(index);
    remaining -= tokens;
  }
  return [...selected].sort((a, b) => a - b);
}

export async function runFullCompaction(deps: FullCompactionDeps): Promise<number> {
  const { messages, strategy } = deps;
  const logger = deps.logger ?? noopLogger;
  const initialCount = strategy.computeCompactCount(messages);
  if (initialCount === 0) return 0;

  // Ask before acting. Compaction is self-initiated, so this is the only chance another
  // capability gets to veto it or to supply the summary itself.
  const verdict = deps.gates === undefined || deps.gates.length === 0 ? undefined : await composeCompactionGates(
    deps.gates,
    (error) => logger.log("warn", "compaction gate failed; ignored", { reason: error instanceof Error ? error.message : String(error) }),
  )({
    address: deps.address,
    reason: deps.trigger === "manual" ? "manual" : "auto",
    messages,
    customInstruction: deps.customInstruction,
    compactCount: initialCount,
    signal: deps.signal,
  });
  if (verdict?.cancel === true) {
    logger.log("debug", "compaction cancelled by a capability gate", { count: initialCount });
    return 0;
  }

  const tokensBefore = estimateTokensForMessages(messages);
  const trigger = deps.trigger ?? "auto";
  logger.log("debug", "compaction start", { trigger, count: initialCount, tokensBefore });
  deps.emit?.({ type: "compaction.started", trigger, instruction: deps.customInstruction });

  const { summary, count } = verdict?.replacement
    ? { summary: verdict.replacement.summary, count: clampCount(verdict.replacement.count ?? initialCount, messages.length) }
    : await summarize(deps, initialCount);

  const baseTokens = estimateTokensForMessages([summaryMessage(summary), ...messages.slice(count)]);
  const retained = retainedPrompts(deps, count, tokensBefore - baseTokens, baseTokens);
  const tokensAfter = baseTokens + estimateTokensForMessages(retained.map((index) => messages[index]!));

  // One checkpoint. Retained prompts are never delivered or journaled as new inputs.
  deps.context.applyCompaction({ summary, compactedCount: count, tokensBefore, tokensAfter, retained });
  deps.injection?.onContextCompacted(count, retained.length);
  if (deps.injection) {
    deps.injection.runAtTurnBoundary(
      {
        trigger: "compaction",
        history: messages,
        sessionId: deps.sessionId,
        address: deps.address,
        originOf: (message) => deps.context.originOf(message),
      },
      (result, injectorId) => {
        const message: Message = {
          role: "user",
          content: [{ type: "text", text: systemReminder(result.text) }],
          timestamp: Date.now(),
        };
        deps.context.appendMessage(message, {
          kind: "injection",
          injectorId,
          variant: result.variant ?? injectorId,
        });
      },
    );
  }

  logger.log("debug", "compaction done", { trigger, tokensBefore, tokensAfter, compactedCount: count });
  deps.emit?.({ type: "compaction.completed", trigger, summary, tokensBefore, tokensAfter, compactedCount: count });
  return count;
}

/** A gate-supplied count must still be a valid splice point, or `applyCompaction` corrupts history. */
function clampCount(count: number, total: number): number {
  if (!Number.isInteger(count) || count < 1) return 1;
  return Math.min(count, total);
}

/** What one summary request covers: `messages[from, count)`, plus an earlier summary at 0. */
interface Selection {
  readonly count: number;
  readonly from: number;
}

/**
 * Ask the model for the summary. Only a request that is too big, or an answer that ran out of
 * room, is worth asking again with less: any other failure has already been retried by
 * `completeWithRetry` and would fail the same way whatever the size, so it is thrown.
 */
async function summarize(deps: FullCompactionDeps, initialCount: number): Promise<{ summary: string; count: number }> {
  const logger = deps.logger ?? noopLogger;
  const updating = startsWithSummary(deps);
  const instruction = compactionInstruction(deps.customInstruction, updating);
  let withTools = true;
  let askedTwice = false;
  let selection: Selection = { count: initialCount, from: 0 };

  for (let attempt = 0; ; attempt++) {
    deps.signal.throwIfAborted();
    const request = summaryRequest(deps, selection, instruction, withTools);
    const { count } = selection;
    logger.log("debug", "compaction llm request", logDataPolicy.dontLogModelData
      ? { model: deps.model.id, attempt, ...selection, messages: request.messages.length }
      : { model: deps.model.id, attempt, ...selection, system: request.systemPrompt, messages: request.messages });

    const message = await completeWithRetry(
      deps.model, request, { signal: deps.signal, responseRetries: DEFAULT_MAX_RETRIES_PER_STEP }, undefined, logger,
    );
    deps.signal.throwIfAborted();
    const summary = textOf(message);
    logger.log("debug", "compaction llm response", logDataPolicy.dontLogModelData
      ? { model: deps.model.id, attempt, stopReason: message.stopReason, usage: message.usage }
      : { model: deps.model.id, attempt, stopReason: message.stopReason, summary, usage: message.usage });

    const overflow = isContextOverflowResponse(message, deps.model.contextWindow);
    if (!overflow && message.stopReason !== "length") {
      if (message.stopReason !== "stop" && message.stopReason !== "toolUse") {
        throw new Error(`Compaction request failed: ${message.errorMessage ?? message.stopReason}`);
      }
      if (message.stopReason === "stop" && summary.trim().length > 0) return { summary, count };
      // It called a tool, or said nothing. Take the tools away and ask once more before
      // concluding that the size is the problem.
      withTools = false;
      if (!askedTwice) {
        askedTwice = true;
        continue;
      }
    }

    const next = narrow(deps, initialCount, selection, attempt, overflow);
    if (next === undefined) throw new Error("Compaction failed to produce a complete summary after retries.");
    logger.log("warn", "compaction retry", { attempt: attempt + 1, overflow, stopReason: message.stopReason, ...next });
    selection = next;
  }
}

/**
 * The next smaller request. First keep more of the recent messages verbatim, which loses nothing.
 * When that cannot be enough, leave out the oldest ones: the user's own words among them are
 * retained by `retainedPrompts`, and without this step a history larger than the window (after
 * switching to a smaller model, say) could never be compacted at all.
 */
function narrow(
  deps: FullCompactionDeps, initialCount: number, last: Selection, attempt: number, overflow: boolean,
): Selection | undefined {
  const prefix = deps.messages.slice(0, initialCount);
  const size = estimateTokensForMessages(prefix);
  const window = deps.strategy.effectiveWindow;
  const hopeless = overflow && window > 0 && size > window;
  if (last.from === 0 && !hopeless && attempt < MAX_TAIL_REDUCTIONS) {
    const count = deps.strategy.reduceCompactOnOverflow(deps.messages.slice(0, last.count));
    if (count > 0 && count < last.count) return { count, from: 0 };
  }
  for (const ratio of OMISSION_RATIOS) {
    const from = omitOldest(prefix, startsWithSummary(deps), (window > 0 ? Math.min(window, size) : size) * ratio);
    if (from > last.from) return { count: initialCount, from };
  }
  return undefined;
}

/** Where the longest valid suffix of `prefix` within `budget` starts, or the shortest one if none fits. */
function omitOldest(prefix: readonly Message[], keepFirst: boolean, budget: number): number {
  let used = keepFirst ? estimateTokensForMessage(prefix[0]!) : 0;
  const first = keepFirst ? 1 : 0;
  let best = 0;
  for (let i = prefix.length - 1; i > first; i--) {
    used += estimateTokensForMessage(prefix[i]!);
    if (used > budget && best > 0) break;
    if (canStartAt(prefix, i)) best = i;
  }
  return best;
}

/** A request may not open on a tool result, nor on anything that belongs to the call before it. */
function canStartAt(messages: readonly Message[], index: number): boolean {
  return messages[index]!.role === "user" || canSplitAfter(messages, index - 1);
}

function startsWithSummary(deps: FullCompactionDeps): boolean {
  const first = deps.messages[0];
  return first !== undefined && deps.context.originOf(first)?.kind === "compaction_summary";
}

/**
 * The conversation exactly as the last step sent it, with the instruction added at the end: same
 * system prompt, tools and settings, so the provider reads the history from its cache. Only a
 * context that has not been sent to this model yet is summarized without them.
 */
function summaryRequest(deps: FullCompactionDeps, selection: Selection, instruction: string, withTools: boolean): LlmRequest {
  const { from, count } = selection;
  const last = deps.context.requestPrefix(deps.model);
  const tools = withTools ? last?.tools : undefined;
  const kept = from === 0
    ? deps.messages.slice(0, count)
    : [...(startsWithSummary(deps) ? deps.messages.slice(0, 1) : []), omissionNote(from), ...deps.messages.slice(from, count)];
  const history = last?.deferEnabled && tools !== undefined
    ? withToolLoads({ messages: kept, originOf: (m) => deps.context.originOf(m) }, new Set(tools.map((tool) => tool.name)))
    : kept;
  const params = last?.params === undefined ? undefined : withoutAnswerLimits(last.params);
  return {
    systemPrompt: last?.systemPrompt ?? deps.system,
    messages: [...history, instructionUserMessage(instruction)],
    ...(tools !== undefined ? { tools } : {}),
    ...(params !== undefined ? { params } : {}),
    ...(last?.sessionId !== undefined ? { providerOptions: { sessionId: last.sessionId } } : {}),
  };
}

/** The agent's output limit and forced tool choice are about its own answers, not this one. */
function withoutAnswerLimits(params: ModelSettings): ModelSettings {
  const drop = (options: object): Record<string, unknown> =>
    Object.fromEntries(Object.entries(options).filter(([key]) => !ANSWER_LIMITS.has(key)));
  const { providerOptions, ...common } = params;
  return {
    ...drop(common),
    ...(providerOptions !== undefined
      ? { providerOptions: Object.fromEntries(Object.entries(providerOptions).map(([api, options]) => [api, drop(options ?? {})])) }
      : {}),
  } as ModelSettings;
}

const ANSWER_LIMITS: ReadonlySet<string> = new Set(["maxTokens", "toolChoice"]);

function omissionNote(from: number): Message {
  return instructionUserMessage(
    `[Messages before this point (up to message ${String(from)}) were left out because the conversation no longer fits. `
    + "Say in the briefing that they were not seen, and do not guess what they contained.]",
  );
}

function instructionUserMessage(text: string): Message {
  return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

function textOf(message: AssistantMessage): string {
  return message.content
    .filter((p): p is TextContent => p.type === "text")
    .map((p) => p.text)
    .join("");
}
