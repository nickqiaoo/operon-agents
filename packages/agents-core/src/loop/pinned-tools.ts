import type { ToolSchema } from "../protocol/index.ts";
import type { Tool } from "../tool/types.ts";

/** Why a tool cannot be called now. Undefined when it is not one to wait for. */
export type WhyMissing = (name: string) => Promise<string | undefined>;

/**
 * Stand-ins for the tools this conversation's requests declare whose MCP server is away for now.
 * Leaving them out would change the request twice, when the server goes and when it returns, and
 * each time the provider would process the whole conversation again. A call gets the reason.
 */
export async function heldTools(sent: readonly ToolSchema[], present: readonly Tool[], whyMissing: WhyMissing): Promise<Tool[]> {
  const names = new Set(present.map((tool) => tool.schema.name));
  const held: Tool[] = [];
  for (const schema of sent) {
    if (names.has(schema.name) || await whyMissing(schema.name) === undefined) continue;
    held.push({
      schema,
      resolve: async () => {
        throw new Error(await whyMissing(schema.name) ?? `The tool "${schema.name}" is available again. Repeat the call.`);
      },
    });
  }
  return held;
}

/**
 * The same for a model that defers these tools, whose requests do not declare them: why each tool of
 * `known` that is not `present` cannot be called now.
 */
export async function awayTools(known: Iterable<string>, present: readonly Tool[], whyMissing: WhyMissing): Promise<Map<string, string>> {
  const names = new Set(present.map((tool) => tool.schema.name));
  const away = new Map<string, string>();
  for (const name of new Set(known)) {
    const reason = names.has(name) ? undefined : await whyMissing(name);
    if (reason !== undefined) away.set(name, reason);
  }
  return away;
}

/**
 * The definitions to send: those sent before, unchanged and in their old order, then the new ones.
 * Returns `sent` itself when nothing was added or taken away.
 */
export function pinDefinitions(sent: readonly ToolSchema[] | undefined, live: readonly ToolSchema[]): readonly ToolSchema[] {
  const names = new Set(live.map((schema) => schema.name));
  const before = new Set(sent?.map((schema) => schema.name));
  const kept = sent?.filter((schema) => names.has(schema.name)) ?? [];
  // Copies: a provider may edit its definitions in place.
  const added = live.filter((schema) => !before.has(schema.name)).map((schema) => structuredClone(schema));
  return sent !== undefined && kept.length === sent.length && added.length === 0 ? sent : [...kept, ...added];
}

/**
 * For a failed call: what the tool takes now, when that is not what the request declares. Without it
 * the model would repeat the call the same way until the next compaction.
 */
export function changedParameters(sent: readonly ToolSchema[] | undefined, live: readonly Tool[], name: string): string | undefined {
  const declared = sent?.find((schema) => schema.name === name);
  const current = live.find((tool) => tool.schema.name === name)?.schema;
  if (declared === undefined || current === undefined || declared === current) return undefined;
  const parameters = JSON.stringify(current.parameters);
  if (parameters === JSON.stringify(declared.parameters)) return undefined;
  return `The parameters of "${name}" changed since this conversation started. They are now: ${parameters}`;
}
