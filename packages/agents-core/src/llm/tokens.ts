import type { Message } from "../protocol/index.ts";

const PER_MESSAGE_OVERHEAD = 4;
/** An image is billed by its pixels, not its bytes. Read downsamples to about this many tokens. */
const IMAGE_TOKENS = 1_600;

/**
 * Tokens per character, by kind of character. One flat ratio only fits English prose: it put
 * Chinese at a quarter of its real size, so a Chinese conversation ran into the window long
 * before compaction thought it was close. These lean high, because compacting a little early
 * costs far less than a rejected request.
 */
const ASCII_WORD = 0.35;
const ASCII_PUNCTUATION_OR_DIGIT = 0.83;
const CJK = 1.05;
const FULL_WIDTH_PUNCTUATION = 2.7;
const OTHER = 1;

function weightOf(code: number): number {
  if (code <= 0x7f) {
    const letterOrSpace = (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || code === 32 || code === 10 || code === 9;
    return letterOrSpace ? ASCII_WORD : ASCII_PUNCTUATION_OR_DIGIT;
  }
  if (
    (code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x3040 && code <= 0x30ff) || (code >= 0xac00 && code <= 0xd7af)
  ) return CJK;
  if ((code >= 0x3000 && code <= 0x303f) || (code >= 0xff00 && code <= 0xffef)) return FULL_WIDTH_PUNCTUATION;
  // Each half of a surrogate pair is visited on its own.
  return code >= 0xd800 && code <= 0xdfff ? OTHER / 2 : OTHER;
}

function weigh(text: string): number {
  let total = 0;
  for (let i = 0; i < text.length; i++) total += weightOf(text.charCodeAt(i));
  return total;
}

export function estimateTokens(text: string): number {
  return Math.ceil(weigh(text));
}

/** Messages are never edited once they are in a history, and every step re-counts all of them. */
const measured = new WeakMap<Message, number>();

export function estimateTokensForMessage(message: Message): number {
  const known = measured.get(message);
  if (known !== undefined) return known;
  let total = PER_MESSAGE_OVERHEAD;
  for (const part of message.content) {
    if (typeof part === "string") total += weigh(part);
    else if (part.type === "text") total += weigh(part.text);
    else if (part.type === "thinking") total += weigh(part.thinking);
    else if (part.type === "toolCall") total += weigh(part.name) + weigh(JSON.stringify(part.arguments ?? {}));
    else total += IMAGE_TOKENS;
  }
  const tokens = Math.ceil(total);
  measured.set(message, tokens);
  return tokens;
}

export function estimateTokensForMessages(messages: readonly Message[]): number {
  let total = 0;
  for (const message of messages) total += estimateTokensForMessage(message);
  return total;
}
