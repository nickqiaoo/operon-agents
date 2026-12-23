import type { Message } from "../../protocol/index.ts";
import { estimateTokensForMessage, estimateTokensForMessages } from "../../llm/tokens.ts";

export interface MicroCompactionConfig {
  readonly keepRecentMessages: number;
  readonly minContentTokens: number;
  readonly cacheMissedThresholdMs: number;
  readonly truncatedMarker: string;
  readonly minContextUsageRatio: number;
}

export const DEFAULT_MICRO_CONFIG: MicroCompactionConfig = {
  keepRecentMessages: 20,
  minContentTokens: 100,
  cacheMissedThresholdMs: 60 * 60 * 1000,
  truncatedMarker: "[Old tool result content cleared]",
  minContextUsageRatio: 0.5,
};

function isMarkerOnly(message: Message, marker: string): boolean {
  if (message.content.length !== 1) return false;
  const part = message.content[0];
  if (typeof part === "string") return part === marker;
  return part?.type === "text" && part.text === marker;
}

/**
 * Clears old tool results once the provider's cache of them has expired and they would be billed
 * in full anyway. Holds no state: what is old follows from the history it is given, so one
 * instance can serve every agent of a session, before and after a full compaction.
 */
export class MicroCompaction {
  readonly config: MicroCompactionConfig;

  constructor(config: Partial<MicroCompactionConfig> = {}) {
    this.config = { ...DEFAULT_MICRO_CONFIG, ...config };
  }

  detectAndApply(messages: Message[], lastAssistantAtMs: number, maxContextTokens: number): number {
    const cacheAgeMs = Date.now() - lastAssistantAtMs;
    if (cacheAgeMs < this.config.cacheMissedThresholdMs) return 0; // cache still hot → never touch

    const ratio = maxContextTokens > 0 ? estimateTokensForMessages(messages) / maxContextTokens : 1;
    if (ratio < this.config.minContextUsageRatio) return 0;

    let cleared = 0;
    for (let i = 0; i < messages.length - this.config.keepRecentMessages; i++) {
      const m = messages[i]!;
      if (
        m.role === "toolResult" &&
        estimateTokensForMessage(m) >= this.config.minContentTokens &&
        !isMarkerOnly(m, this.config.truncatedMarker)
      ) {
        messages[i] = { ...m, content: [{ type: "text", text: this.config.truncatedMarker }] };
        cleared += 1;
      }
    }
    return cleared;
  }
}

/** When the model last answered: the moment the provider last read this history. */
export function lastAssistantAt(messages: readonly Message[]): number | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "assistant") return messages[i]!.timestamp;
  }
  return undefined;
}
