import type { CompactionGate } from "../capability.ts";

/**
 * Several gates as one, asked in order. The first `cancel` wins and ends the pass; the first
 * `replacement` wins and is used verbatim, though a later gate may still cancel. A gate that
 * throws is skipped: a broken arbiter must not be able to wedge compaction shut, or the context
 * would grow until the window blows.
 */
export function composeCompactionGates(gates: readonly CompactionGate[], onError?: (error: unknown) => void): CompactionGate {
  return async (ctx) => {
    let replacement: { readonly summary: string; readonly count?: number } | undefined;
    for (const gate of gates) {
      let result: Awaited<ReturnType<CompactionGate>>;
      try {
        result = await gate(ctx);
      } catch (error) {
        onError?.(error);
        continue;
      }
      if (result?.cancel === true) return { cancel: true };
      replacement ??= result?.replacement;
    }
    return replacement !== undefined ? { replacement } : undefined;
  };
}
