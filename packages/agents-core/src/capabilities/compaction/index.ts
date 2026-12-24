import type { Capability, RunContext, CompactionGate } from "../capability.ts";
import { APIContextOverflowError } from "../../llm/errors.ts";
import type { InjectionManager } from "../injection.ts";
import type { EventSink } from "../../events/index.ts";
import type { AgentEventBody } from "../../events/index.ts";
import { type Logger, noopLogger } from "../../logging/index.ts";
import { CompactionStrategy, DEFAULT_COMPACTION_CONFIG, type CompactionConfig } from "./strategy.ts";
import { lastAssistantAt, MicroCompaction, type MicroCompactionConfig } from "./micro.ts";
import { runFullCompaction } from "./full.ts";
import { estimateTokensForMessages } from "../../llm/tokens.ts";
import { CompactionService, type PendingCompaction } from "./service.ts";
import { DEFAULT_ADDRESS } from "../../store/index.ts";
import type { ChatModel } from "../../llm/define-model.ts";
import type { ConversationContext } from "../../conversation/context.ts";
import type { Message } from "../../protocol/index.ts";

export { CompactionStrategy, DEFAULT_COMPACTION_CONFIG } from "./strategy.ts";
export type { CompactionConfig } from "./strategy.ts";
export { MicroCompaction } from "./micro.ts";
export { estimateTokens, estimateTokensForMessages } from "../../llm/tokens.ts";
export { composeCompactionGates } from "./gates.ts";
export { CompactionService } from "./service.ts";
export type { CompactRequestOptions, PendingCompaction } from "./service.ts";

export interface CompactionOptions {
  /** Compact as if the window were no larger than this. Unset, the model's own window decides. */
  readonly maxContextTokens?: number;
  readonly config?: Partial<CompactionConfig>;
  readonly micro?: boolean | Partial<MicroCompactionConfig>;
  readonly customInstruction?: string;
}

/** For a model that does not say how large its window is. */
const FALLBACK_CONTEXT_WINDOW = 200_000;

/** The window is taken to be this share of a rejected request's size, which is only an estimate. */
const OVERFLOW_SAFETY_RATIO = 0.85;

const BYTE_LIMIT_ERROR = /request_too_large|\(413\)|^413\b/i;

/** What compaction has learned about one agent and the model it runs on. */
interface FrameState {
  readonly model: string;
  failures: number;
  /** Smaller than the model's stated window once the provider has rejected a request below it. */
  observedWindow: number;
}

/** What every hook's context has in common. */
interface FrameContext {
  readonly messages: readonly Message[];
  readonly context: ConversationContext;
  readonly model: ChatModel;
  readonly system?: string;
  readonly signal: AbortSignal;
}

/** Consecutive auto-compaction failures before we stop trying for this agent on this model. A
 *  context that is irrecoverably over the limit otherwise re-attempts a doomed summary on every
 *  single step, burning a model call each time and never making progress. */
const MAX_CONSECUTIVE_FAILURES = 3;

export function compactionCapability(options: CompactionOptions = {}): Capability {
  const mergedConfig: CompactionConfig = {
    ...DEFAULT_COMPACTION_CONFIG,
    ...options.config,
  };
  // Agents of one session run on different models and fail for different reasons, so nothing
  // learned about one may decide for another (docs/state-and-lifetime.md). A new model starts
  // over: neither its window nor the reason the old one failed carries across.
  const frames = new Map<string, FrameState>();
  const frameOf = (ctx: FrameContext): FrameState => {
    const model = JSON.stringify([ctx.model.provider, ctx.model.api, ctx.model.id]);
    const known = frames.get(ctx.context.address);
    if (known?.model === model) return known;
    const fresh: FrameState = { model, failures: 0, observedWindow: Number.POSITIVE_INFINITY };
    frames.set(ctx.context.address, fresh);
    return fresh;
  };
  const windowOf = (ctx: FrameContext): number => Math.min(
    options.maxContextTokens ?? Number.POSITIVE_INFINITY,
    ctx.model.contextWindow > 0 ? ctx.model.contextWindow : FALLBACK_CONTEXT_WINDOW,
    frameOf(ctx).observedWindow,
  );
  const createStrategy = (ctx: FrameContext): CompactionStrategy => {
    const window = windowOf(ctx);
    const strategy = new CompactionStrategy(() => window, () => ctx.model.maxOutputTokens, mergedConfig);
    if (ctx.context.address === DEFAULT_ADDRESS) reportedReserve = strategy.reservedTokens;
    return strategy;
  };
  const usedTokens = (ctx: FrameContext): number =>
    ctx.context.projectedContextTokens(ctx.model) ?? estimateTokensForMessages(ctx.messages);
  const learnWindow = (ctx: FrameContext, error: Error): void => {
    // A limit on the request's bytes (a few large images) says nothing about tokens.
    if (BYTE_LIMIT_ERROR.test(error.message)) return;
    const rejected = Math.floor(usedTokens(ctx) * OVERFLOW_SAFETY_RATIO);
    // Below the room a summary needs there is no usable window left to plan with: a request that
    // small was rejected for some other reason, and believing it would compact at every step.
    const reserve = ctx.model.maxOutputTokens > 0
      ? Math.min(ctx.model.maxOutputTokens, mergedConfig.summaryOutputReserve) : mergedConfig.summaryOutputReserve;
    if (rejected > reserve * 2 && rejected < windowOf(ctx)) frameOf(ctx).observedWindow = rejected;
  };
  // The context report describes the root agent. Before its first step no model is known.
  let reportedReserve = new CompactionStrategy(
    () => options.maxContextTokens ?? FALLBACK_CONTEXT_WINDOW, undefined, mergedConfig,
  ).reservedTokens;
  const micro = options.micro
    ? new MicroCompaction(typeof options.micro === "object" ? options.micro : {})
    : null;
  const service = new CompactionService(() => reportedReserve);

  let injection: InjectionManager | undefined;
  // Live reference from the assembler: reading it at compact() time (not at start()) means gates
  // from capabilities ordered after this one are still seen.
  let gates: readonly CompactionGate[] | undefined;
  let events: EventSink | undefined;
  let logger: Logger = noopLogger;
  let sessionId = "";

  const compact = async (ctx: FrameContext, request?: PendingCompaction): Promise<number> => {
    const frame = frameOf(ctx);
    const address = ctx.context.address;
    const isManual = request !== undefined;
    // Circuit breaker applies to automatic compaction only — an explicit /compact is the user
    // asking again on purpose, and it gets a real attempt (and a real error) every time.
    if (!isManual && frame.failures >= MAX_CONSECUTIVE_FAILURES) return 0;

    try {
      const count = await runFullCompaction({
        messages: ctx.messages,
        context: ctx.context,
        model: ctx.model,
        system: ctx.system,
        signal: ctx.signal,
        strategy: createStrategy(ctx),
        customInstruction: request?.instruction ?? options.customInstruction,
        trigger: isManual ? "manual" : "auto",
        sessionId,
        injection,
        address,
        gates,
        emit: (body: AgentEventBody) => {
          events?.emit({ ...body, address, sessionId });
        },
        logger,
      });
      if (count > 0) service.recordCompleted();
      frame.failures = 0;
      return count;
    } catch (error) {
      // An abort is the user stopping the turn, not a compaction that can't succeed: propagate
      // it untouched and don't count it against the breaker.
      if (ctx.signal.aborted) throw error;
      // A manual request must surface its failure — swallowing it makes /compact look like a
      // no-op. Automatic compaction degrades instead: the step proceeds uncompacted.
      if (isManual) throw error;
      frame.failures += 1;
      const reason = error instanceof Error ? error.message : String(error);
      logger.log("warn", "compaction failed", { address, reason, consecutiveFailures: frame.failures });
      if (frame.failures >= MAX_CONSECUTIVE_FAILURES) {
        logger.log("warn", "compaction circuit breaker tripped — no more automatic compaction for this agent on this model", {
          address, consecutiveFailures: frame.failures,
        });
      }
      return 0;
    }
  };

  return {
    name: "compaction",
    service,
    // The sink and the logger were being picked up in `start`, once per run, from whatever the
    // session held at that moment. They are session-lived, so they are taken once, here.
    openSession: (ctx) => {
      events = ctx.events;
      logger = ctx.logger ?? noopLogger;
    },
    hooks: {
      beforeStep: async (ctx) => {
        // This frame's request only: `beforeStep` runs for every agent in the session.
        const manual = service.consume(ctx.address);
        if (manual !== null) await compact(ctx, manual);
        if (micro) {
          // Truncate on a copy and commit through the journaled mutator. The previous
          // in-place edit of the live array bypassed the journal, so a replay would
          // resurrect every tool result micro-compaction had cleared.
          const trimmed = [...ctx.messages];
          if (micro.detectAndApply(trimmed, lastAssistantAt(trimmed) ?? Date.now(), windowOf(ctx)) > 0) {
            ctx.context.replaceHistory(trimmed);
          }
        }
        if (createStrategy(ctx).shouldBlock(usedTokens(ctx))) {
          await compact(ctx);
        }
        return undefined;
      },
      afterStep: async (ctx) => {
        const strategy = createStrategy(ctx);
        if (strategy.checkAfterStep && strategy.shouldCompact(usedTokens(ctx))) {
          await compact(ctx);
        }
        return undefined;
      },
      // Reactive overflow recovery: the API rejected the request as too large, so the
      // threshold check is skipped — the provider is ground truth and the estimate simply
      // under-counted. The circuit breaker still applies (compact() returns 0 when tripped),
      // and a compaction that made no progress does NOT claim: the turn then fails exactly
      // as it would have without this hook.
      recoverStepError: async (ctx) => {
        if (!(ctx.error instanceof APIContextOverflowError)) return undefined;
        // Remember what did not fit, so the next compaction starts before the provider objects.
        learnWindow(ctx, ctx.error);
        const compacted = await compact(ctx);
        if (compacted <= 0) return undefined;
        return { recovered: true };
      },
    },
    start: (ctx: RunContext) => {
      injection = ctx.injection;
      gates = ctx.gates.compaction;
      sessionId = ctx.sessionId;
    },
  };
}
