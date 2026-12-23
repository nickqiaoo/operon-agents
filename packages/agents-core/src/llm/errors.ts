import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import type { AssistantMessage } from "../protocol/index.ts";

export class ChatProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChatProviderError";
  }
}

export class APIConnectionError extends ChatProviderError {
  constructor(message: string) {
    super(message);
    this.name = "APIConnectionError";
  }
}

export class APITimeoutError extends ChatProviderError {
  constructor(message: string) {
    super(message);
    this.name = "APITimeoutError";
  }
}

export class APIStatusError extends ChatProviderError {
  readonly statusCode: number;
  readonly requestId: string | null;

  constructor(statusCode: number, message: string, requestId?: string | null) {
    super(message);
    this.name = "APIStatusError";
    this.statusCode = statusCode;
    this.requestId = requestId ?? null;
  }
}

export class APIContextOverflowError extends APIStatusError {
  constructor(statusCode: number, message: string, requestId?: string | null) {
    super(statusCode, message, requestId);
    this.name = "APIContextOverflowError";
  }
}

export class APIEmptyResponseError extends ChatProviderError {
  constructor(message: string) {
    super(message);
    this.name = "APIEmptyResponseError";
  }
}

/** Overflow wordings pi's list does not have yet. */
const EXTRA_OVERFLOW_PATTERNS: readonly RegExp[] = [
  // Anthropic, input plus max_tokens: "input length and `max_tokens` exceed context limit: 188240 + 21333 > 200000"
  /exceeds? (?:the )?context limit/i,
];

/**
 * Whether the provider rejected (or silently truncated) this request for being larger than the
 * window. Recognising the wording of each provider is pi's job: it talks to them. `contextWindow`
 * adds the providers that cut the input to fit and answer `length` with no output at all.
 */
export function isContextOverflowResponse(message: AssistantMessage, contextWindow?: number): boolean {
  // A `stop` that reports more input than the window is a real answer, so pi's check for that
  // case is left out: discarding it would throw away work that was done and paid for.
  if (message.stopReason === "length") return isContextOverflow(message, contextWindow);
  if (message.stopReason !== "error") return false;
  return isContextOverflow(message) || EXTRA_OVERFLOW_PATTERNS.some((pattern) => pattern.test(message.errorMessage ?? ""));
}

export function isContextOverflowErrorCode(code: string | null | undefined): boolean {
  return code === "context_length_exceeded";
}

/** `isContextOverflowResponse` for a caller that only has the error text. */
export function isContextOverflowMessage(message: string): boolean {
  return isContextOverflowResponse({ stopReason: "error", errorMessage: message } as AssistantMessage);
}

export function isContextOverflowStatusError(statusCode: number, message: string): boolean {
  if (statusCode !== 400 && statusCode !== 413 && statusCode !== 422) return false;
  return isContextOverflowMessage(message);
}

export function normalizeAPIStatusError(
  statusCode: number,
  message: string,
  requestId?: string | null,
): APIStatusError {
  if (isContextOverflowStatusError(statusCode, message)) {
    return new APIContextOverflowError(statusCode, message, requestId);
  }
  return new APIStatusError(statusCode, message, requestId);
}
