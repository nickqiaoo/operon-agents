import type { ChatModel } from "./define-model.ts";
import { isContextOverflowResponse } from "./errors.ts";
import { streamResult } from "./model.ts";
import type { CallOptions, HttpExchange, LlmRequest } from "./model.ts";
import { DEFAULT_REQUEST_RETRY_POLICY, requestRetryDelayMs, type RequestRetryPolicy } from "./request-retry.ts";
import type { AssistantMessage, AssistantMessageEvent, ToolCall } from "../protocol/index.ts";
import { type Logger, logDataPolicy, noopLogger } from "../logging/index.ts";

export const DEFAULT_MAX_RETRIES_PER_STEP = 3;
const BASE_DELAY_MS = 300;
const MAX_BACKOFF_MS = 32_000;

export interface StepRetryingEvent {
  readonly type: "step_retrying";
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly delayMs: number;
  readonly reason?: string;
}

export interface StepResetEvent {
  readonly type: "step_reset";
  readonly discardedAttempt: number;
  readonly nextAttempt: number;
  readonly reason?: string;
}

export interface StreamWithRetryInput {
  readonly onAttempt?: () => void;
  readonly model: ChatModel;
  readonly request: LlmRequest;
  readonly call?: CallOptions;
  readonly maxRetries?: number;
  readonly onEvent?: (event: AssistantMessageEvent) => void;
  readonly onRetrying?: (event: StepRetryingEvent) => void;
  readonly onReset?: (event: StepResetEvent) => void;
  readonly onDropPartial?: (failed: AssistantMessage) => void;
  readonly logger?: Logger;
}

export interface StreamWithRetryResult {
  readonly message: AssistantMessage;
  readonly stopReason: AssistantMessage["stopReason"];
}

interface AttemptResult {
  readonly message: AssistantMessage;
  readonly surfaced: boolean;
  readonly mode: "stream" | "complete";
}

/**
 * Retries a failed step, the only place besides `completeWithRetry` that does: pi's retries are
 * off so that every wait reaches `onRetrying`.
 *
 * The two kinds of failure have separate budgets. A request that never got a response costs
 * nothing to resend and may need minutes to clear (`ModelConnection.maxRetries`). A response that
 * failed after it started has been paid for, so it gets the few retries in `maxRetries`.
 */
export async function streamWithRetry(input: StreamWithRetryInput): Promise<StreamWithRetryResult> {
  const { model, request, call } = input;
  const logger = input.logger ?? noopLogger;
  const maxRetries = input.maxRetries ?? DEFAULT_MAX_RETRIES_PER_STEP;
  const signal = call?.signal;
  const requestPolicy = requestPolicyOf(model);
  let useCompleteFallback = false;
  let responseRetries = 0;
  let requestRetries = 0;

  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const mode: AttemptResult["mode"] = useCompleteFallback ? "complete" : "stream";
    logger.log("debug", "llm request", logDataPolicy.dontLogModelData
      ? { model: model.id, attempt, mode, messages: request.messages.length, tools: request.tools?.length ?? 0 }
      : { model: model.id, attempt, mode, system: request.systemPrompt, messages: request.messages, tools: request.tools?.map((t) => t.name), params: request.params });

    let exchange: HttpExchange | undefined;
    const observe = (seen: HttpExchange): void => {
      exchange = seen;
    };
    const attemptRequest = observeResponses(request, observe);
    const attemptCall: CallOptions = { ...call, onHttpExchange: observe };
    input.onAttempt?.();
    const attemptResult = useCompleteFallback
      ? await runCompleteAttempt(model, attemptRequest, attemptCall)
      : await runStreamAttempt(model, attemptRequest, attemptCall, input.onEvent);
    const result: StreamWithRetryResult = { message: attemptResult.message, stopReason: attemptResult.message.stopReason };

    if (result.stopReason !== "error") {
      if (attemptResult.mode === "complete") emitMessageEvents(result.message, input.onEvent);
      logger.log("debug", "llm response", logDataPolicy.dontLogModelData
        ? { model: model.id, attempt, mode: attemptResult.mode, stopReason: result.stopReason, usage: result.message.usage }
        : { model: model.id, attempt, mode: attemptResult.mode, stopReason: result.stopReason, content: result.message.content, usage: result.message.usage });
      return result; // success (stop / toolUse / length / aborted)
    }

    let retry: { readonly attempt: number; readonly maxAttempts: number; readonly delayMs: number } | undefined;
    if (!isContextOverflowResponse(result.message)) {
      if (failedAfterResponseStarted(attemptResult.surfaced, (exchange as HttpExchange | undefined)?.status)) {
        if (responseRetries < maxRetries) {
          retry = { attempt: responseRetries + 1, maxAttempts: maxRetries, delayMs: retryDelayMs(responseRetries) };
          responseRetries++;
        }
      } else {
        const delayMs = requestRetryDelayMs(result.message, exchange, requestRetries, requestPolicy);
        if (delayMs !== undefined) {
          retry = { attempt: requestRetries + 1, maxAttempts: requestPolicy.maxRetries, delayMs };
          requestRetries++;
        }
      }
    }
    if (retry === undefined) {
      logger.log("error", "llm error", { model: model.id, attempt, mode: attemptResult.mode, reason: result.message.errorMessage });
      return result; // give up → environment error as the result
    }

    input.onDropPartial?.(result.message);
    if (attemptResult.surfaced) {
      useCompleteFallback = true;
      input.onReset?.({
        type: "step_reset",
        discardedAttempt: attempt + 1,
        nextAttempt: attempt + 2,
        reason: result.message.errorMessage,
      });
    }

    logger.log("warn", "llm retry", { model: model.id, ...retry, reason: result.message.errorMessage });
    input.onRetrying?.({ type: "step_retrying", ...retry, reason: result.message.errorMessage });
    await abortableSleep(retry.delayMs, signal);
  }
}

/**
 * `model.complete` with the request retries a step gets, for callers outside the turn loop.
 * `policy` overrides the model's, for a caller that cannot wait minutes.
 * With `until`, the answer is taken as soon as its text satisfies it, without waiting for the
 * rest — a stop sequence that works on every API and model.
 *
 * A response that breaks off after it started is only sent again up to `responseRetries` times,
 * none by default: it has been paid for, and a caller with a deadline would rather fail.
 */
export async function completeWithRetry(
  model: ChatModel,
  request: LlmRequest,
  call?: CallOptions & {
    readonly until?: (text: string) => boolean;
    readonly responseRetries?: number;
    /** Called once per provider response, before any retry. */
    readonly onResult?: (message: AssistantMessage, exchange?: HttpExchange) => void;
  },
  policy?: Partial<RequestRetryPolicy>,
  logger: Logger = noopLogger,
): Promise<AssistantMessage> {
  const resolved = { ...requestPolicyOf(model), ...policy };
  const { until, onResult, responseRetries = 0, ...callOptions } = call ?? {};
  let requestRetries = 0;
  let brokenResponses = 0;
  for (;;) {
    let exchange: HttpExchange | undefined;
    const attemptCall: CallOptions = {
      ...callOptions,
      onHttpExchange: (seen) => { exchange = seen; callOptions.onHttpExchange?.(seen); },
    };
    const attemptRequest = onResult || responseRetries > 0 ? observeResponses(request, (seen) => { exchange = seen; }) : request;
    const message = until === undefined
      ? await model.complete(attemptRequest, attemptCall)
      : await completeUntil(model, attemptRequest, attemptCall, until, onResult !== undefined);
    onResult?.(message, exchange);
    if (message.stopReason !== "error" || isContextOverflowResponse(message)) return message;
    // Without `responseRetries` a broken response is judged like a failed request, as before.
    const broken = responseRetries > 0 && failedAfterResponseStarted(false, (exchange as HttpExchange | undefined)?.status);
    const delayMs = !broken
      ? requestRetryDelayMs(message, exchange, requestRetries, resolved)
      : brokenResponses < responseRetries ? retryDelayMs(brokenResponses) : undefined;
    if (delayMs === undefined) return message;
    const attempt = broken ? ++brokenResponses : ++requestRetries;
    logger.log("warn", "llm retry", { model: model.id, attempt, maxAttempts: broken ? responseRetries : resolved.maxRetries, delayMs, reason: message.errorMessage });
    await abortableSleep(delayMs, call?.signal);
  }
}

/** How long a response whose answer was already taken may run on before it is cut off. */
const UNREAD_TAIL_MS = 1_000;
// Most usage-only final chunks arrive immediately. Don't hold up a tool for a rambling model.
const METERED_TAIL_MS = 100;

/**
 * `model.complete`, returning at the first text that satisfies `until`. The rest is not aborted on
 * the spot: a model that is done anyway ends within moments, and its connection stays reusable.
 */
async function completeUntil(
  model: ChatModel,
  request: LlmRequest,
  call: CallOptions,
  until: (text: string) => boolean,
  metered: boolean,
): Promise<AssistantMessage> {
  const cut = new AbortController();
  const signal = call.signal === undefined ? cut.signal : AbortSignal.any([call.signal, cut.signal]);
  const stream = model.stream(request, { ...call, signal });
  let text = "";
  for await (const event of stream) {
    if (event.type !== "text_delta") continue;
    text += event.delta;
    if (!until(text)) continue;
    const timer = setTimeout(() => cut.abort(), metered ? METERED_TAIL_MS : UNREAD_TAIL_MS);
    const partial: AssistantMessage = { ...event.partial, content: [{ type: "text", text }], stopReason: "stop" };
    const tail = stream.result().catch(() => partial).finally(() => clearTimeout(timer));
    if (!metered) return partial;
    // Usage often arrives only in the final event. Bound the wait by a short tail
    // deadline, even for a provider that ignores abort. The early verdict stays fixed.
    const final = await Promise.race([tail, new Promise<AssistantMessage>((resolve) => {
      if (signal.aborted) resolve(partial);
      else signal.addEventListener("abort", () => resolve(partial), { once: true });
    })]);
    return { ...partial, usage: final.usage ?? partial.usage, responseId: final.responseId ?? partial.responseId };
  }
  return stream.result();
}

/** Test doubles cast to `ChatModel` carry no policy. */
function requestPolicyOf(model: ChatModel): RequestRetryPolicy {
  return (model.requestRetry as RequestRetryPolicy | undefined) ?? DEFAULT_REQUEST_RETRY_POLICY;
}

async function runStreamAttempt(
  model: ChatModel,
  request: LlmRequest,
  call: CallOptions | undefined,
  onEvent: ((event: AssistantMessageEvent) => void) | undefined,
): Promise<AttemptResult> {
  let surfaced = false;
  const message = await streamResult(model.stream(request, call), {
    onEvent: (event) => {
      if (isSurfacedEvent(event)) surfaced = true;
      onEvent?.(event);
    },
  });
  return { message, surfaced, mode: "stream" };
}

async function runCompleteAttempt(
  model: ChatModel,
  request: LlmRequest,
  call: CallOptions | undefined,
): Promise<AttemptResult> {
  return { message: await model.complete(request, call), surfaced: false, mode: "complete" };
}

/**
 * Replay a non-streamed message as the event sequence a streamed one would have produced, so
 * the `complete` fallback looks identical downstream.
 *
 * Only reasons that describe a finished, content-bearing message are replayed. `error` and
 * `aborted` never were; `pending` (a partial message) and `deferred` (content parked behind a
 * handle we do not poll) join them — synthesizing a `done` for either would announce an answer
 * that is not there. The turn loop maps both to `error` on its own.
 */
function emitMessageEvents(message: AssistantMessage, onEvent: ((event: AssistantMessageEvent) => void) | undefined): void {
  if (onEvent === undefined) return;
  const reason = message.stopReason;
  if (reason !== "stop" && reason !== "length" && reason !== "toolUse") return;
  onEvent({ type: "start", partial: message });
  for (let contentIndex = 0; contentIndex < message.content.length; contentIndex++) {
    const part = message.content[contentIndex]!;
    if (part.type === "text") {
      if (part.text.length === 0) continue;
      onEvent({ type: "text_start", contentIndex, partial: message });
      onEvent({ type: "text_delta", contentIndex, delta: part.text, partial: message });
      onEvent({ type: "text_end", contentIndex, content: part.text, partial: message });
    } else if (part.type === "thinking") {
      if (part.thinking.length === 0) continue;
      onEvent({ type: "thinking_start", contentIndex, partial: message });
      onEvent({ type: "thinking_delta", contentIndex, delta: part.thinking, partial: message });
      onEvent({ type: "thinking_end", contentIndex, content: part.thinking, partial: message });
    } else {
      onEvent({ type: "toolcall_start", contentIndex, partial: message });
      const delta = toolArgumentsDelta(part);
      if (delta.length > 0) onEvent({ type: "toolcall_delta", contentIndex, delta, partial: message });
      onEvent({ type: "toolcall_end", contentIndex, toolCall: part, partial: message });
    }
  }
  onEvent({ type: "done", reason, message });
}

function toolArgumentsDelta(call: ToolCall): string {
  if (typeof call.arguments === "string") return call.arguments;
  return JSON.stringify(call.arguments ?? {});
}

function isSurfacedEvent(event: AssistantMessageEvent): boolean {
  switch (event.type) {
    case "text_delta":
    case "thinking_delta":
    case "toolcall_delta":
      return event.delta.length > 0;
    case "text_end":
      return event.content.length > 0;
    case "thinking_end":
      return event.content.length > 0;
    case "toolcall_start":
    case "toolcall_end":
      return true;
    default:
      return false;
  }
}

/** Report each response pi surfaces to `observe`, ahead of any `onResponse` already set. */
function observeResponses(request: LlmRequest, observe: (exchange: HttpExchange) => void): LlmRequest {
  const prior = request.providerOptions?.["onResponse"] as ((...args: unknown[]) => unknown) | undefined;
  return {
    ...request,
    providerOptions: {
      ...request.providerOptions,
      onResponse: async (response: Required<HttpExchange>, ...rest: unknown[]): Promise<void> => {
        observe(response);
        await prior?.(response, ...rest);
      },
    },
  };
}

/** Output was shown, or the last HTTP response succeeded: either way the failure came later. */
function failedAfterResponseStarted(surfaced: boolean, httpStatus: number | undefined): boolean {
  return surfaced || (httpStatus !== undefined && httpStatus >= 200 && httpStatus < 300);
}

function retryDelayMs(attempt: number): number {
  const baseDelay = Math.min(BASE_DELAY_MS * 2 ** attempt, MAX_BACKOFF_MS);
  return Math.round(baseDelay + Math.random() * 0.25 * baseDelay);
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
