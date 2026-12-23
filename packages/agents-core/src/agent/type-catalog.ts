import { createHash } from "node:crypto";
import { systemReminder } from "../capabilities/injection.ts";
import type { ConversationContext } from "../conversation/context.ts";
import type { SubagentInfo } from "./profiles.ts";

export const AGENT_TYPES_INJECTOR = "agent-types";

/**
 * Tell the model which agent types it can start, in a message rather than in the description of
 * `Agent` and `Workflow`. Tools are the front of every request: a type that comes or goes would
 * change them, and the provider would process the whole conversation again.
 *
 * The conversation itself says what the model was told, so the full list comes first and again after
 * a compaction removed it. In between only the differences are added. Called once per model request.
 */
export function announceAgentTypes(context: ConversationContext, types: readonly SubagentInfo[]): void {
  const told = new Map<string, string | null>();
  for (const message of context.messages) {
    const origin = context.originOf(message);
    if (origin?.kind !== "injection" || origin.injectorId !== AGENT_TYPES_INJECTOR) continue;
    for (const [name, digest] of Object.entries(origin.digests ?? {})) told.set(name, digest);
  }
  const lines = new Map(types.map((type) => [type.name, `- ${type.name}${type.description ? `: ${type.description}` : ""}`]));
  const digests: Record<string, string | null> = {};
  const [added, updated, removed]: [string[], string[], string[]] = [[], [], []];
  for (const [name, line] of lines) {
    const digest = createHash("sha256").update(line).digest("hex").slice(0, 32);
    const before = told.get(name) ?? null;
    if (before === digest) continue;
    digests[name] = digest;
    (before === null ? added : updated).push(line);
  }
  for (const [name, digest] of told) {
    if (digest === null || lines.has(name)) continue;
    digests[name] = null;
    removed.push(`- ${name}`);
  }
  const parts = [
    added.length > 0 && `${told.size === 0 ? "Available agent types" : "These agent types are now available as well"}:\n${added.join("\n")}`,
    updated.length > 0 && `These agent types have a new description:\n${updated.join("\n")}`,
    removed.length > 0 && `These agent types are no longer available. Do not use them:\n${removed.join("\n")}`,
  ].filter((part) => part !== false);
  if (parts.length === 0) return;
  context.appendMessage(
    { role: "user", content: [{ type: "text", text: systemReminder(parts.join("\n\n")) }], timestamp: Date.now() },
    { kind: "injection", injectorId: AGENT_TYPES_INJECTOR, variant: told.size === 0 ? "full" : "changed", digests },
  );
}
