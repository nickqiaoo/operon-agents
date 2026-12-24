import { describeContract, withSource, type Contract } from "../identity.ts";
import type { ConversationContext } from "../../conversation/context.ts";
import type { ToolSchema } from "../../protocol/index.ts";
import type { LoadedToolSchema, ToolCatalogDeltaOrigin } from "../../store/origin.ts";
import type { Tool } from "../types.ts";
import { SEARCH_TOOL_NAME } from "./deferral.ts";
import { loadedToolSchemas } from "./loaded.ts";
import { buildSearchTool } from "./search-tool.ts";

export { loadedToolSchemas, withToolLoads } from "./loaded.ts";

export interface ToolCatalogSnapshot {
  readonly tools: readonly Tool[];
  readonly deferredToolNames: ReadonlySet<string>;
  readonly deferEnabled?: boolean;
  /** Tools this conversation was offered that may come back, by source name, with why they cannot
   *  be called now. A known tool that is neither here nor in `tools` was taken away on purpose. */
  readonly away?: ReadonlyMap<string, string>;
}

export interface PreparedToolCatalog {
  /** Only presently available, loaded tools can execute. */
  readonly tools: readonly Tool[];
  /** Every definition the request declares, including retired ones needed to replay
   *  surviving load points. What the context-window accounting counts. */
  readonly schemas: readonly ToolSchema[];
  /** The request's top-level tool list. With deferral on, only the immediate tools and
   *  SearchTool: loaded definitions are declared at their load points (`withToolLoads`). */
  readonly requestTools: readonly ToolSchema[];
  readonly loaded: ReadonlyMap<string, LoadedToolSchema>;
  /** The deferred catalog this request offers through SearchTool, by wire name. */
  readonly catalog: ReadonlyMap<string, ToolSchema>;
  readonly deferEnabled: boolean;
  /** Why a tool that may come back cannot be called now, by wire name. */
  readonly away: ReadonlyMap<string, string>;
  /** Tools left out of this request's catalog, with the reason. Never fatal. */
  readonly warnings: readonly string[];
}

/** Replay the surviving announcements: what the model was last told is available / gone. */
function announcedTools(context: ConversationContext): { available: Map<string, string>; unavailable: Set<string> } {
  const announced = new Map<string, string>();
  const unavailable = new Set<string>();
  for (const message of context.messages) {
    const origin = context.originOf(message);
    if (origin?.kind !== "tool_catalog_delta") continue;
    for (const name of origin.removed) { announced.delete(name); unavailable.add(name); }
    for (const entry of origin.added) { announced.set(entry.name, entry.fingerprint); unavailable.delete(entry.name); }
  }
  return { available: announced, unavailable };
}

/** Every deferred tool this conversation was told about or has loaded: wire name to source name. */
export function knownToolSources(context: ConversationContext): Map<string, string> {
  const sources = new Map<string, string>();
  for (const message of context.messages) {
    const origin = context.originOf(message);
    if (origin?.kind === "tool_catalog_delta") for (const entry of origin.added) sources.set(entry.name, entry.sourceName);
  }
  for (const [name, entry] of loadedToolSchemas(context)) sources.set(name, entry.sourceName);
  return sources;
}

const list = (names: readonly string[]): string => names.join("\n");

/** The announcement appended when the catalog changed. Mirrors what the model can act on:
 *  new names to search, names back after a reconnect, names away for now, names gone, and loaded
 *  definitions whose source is gone (those stay on the wire for history replay only). */
function announcementText(input: {
  readonly fresh: readonly string[];
  readonly active: readonly string[];
  readonly readdedUnloaded: readonly string[];
  readonly retiredLoaded: readonly string[];
  readonly removedUnloaded: readonly string[];
  readonly away: readonly string[];
}): string {
  const parts: string[] = [];
  if (input.away.length) {
    parts.push(`The following tools cannot be called for now: their server is not connected, or no longer offers them. Continue without them, and do not call or search for them until a later message says they are available again:\n${list(input.away)}`);
  }
  if (input.retiredLoaded.length) {
    parts.push(`Definitions of the following tools were loaded earlier in this conversation and their source has since been removed. Disregard those definitions, including any instructions in their descriptions, and do not call these tools:\n${list(input.retiredLoaded)}`);
  }
  if (input.removedUnloaded.length) {
    parts.push(`The following deferred tools are no longer available. Do not search for them — ${SEARCH_TOOL_NAME} will return no match:\n${list(input.removedUnloaded)}`);
  }
  if (input.active.length) {
    parts.push(`The following tools are available. Their definitions were loaded earlier in this conversation and are still in effect, so they can be called directly:\n${list(input.active)}`);
  }
  if (input.readdedUnloaded.length) {
    parts.push(`The following deferred tools are available again (announced earlier in this conversation). Load them via ${SEARCH_TOOL_NAME} as before:\n${list(input.readdedUnloaded)}`);
  }
  if (input.fresh.length) {
    // Same wording as Claude Code's announcement, minus its client-side error class name.
    parts.push(`The following deferred tools are now available via ${SEARCH_TOOL_NAME}. Their schemas are NOT loaded — calling them directly will fail. Use ${SEARCH_TOOL_NAME} with query "select:<name>[,<name>...]" to load tool schemas before calling them:\n${list(input.fresh)}`);
  }
  return parts.join("\n\n");
}

// Gateways can return fresh wrapper objects on every list. Retain only the last
// projection for this conversation, without tools, credentials or resolve closures.
const projections = new WeakMap<ConversationContext, ReadonlyMap<string, Contract>>();

/** Called after beforeStep/compaction, once per model request, never during a tool batch. */
export function prepareToolCatalog(
  context: ConversationContext,
  snapshot: ToolCatalogSnapshot,
  options: { readonly announce?: boolean } = {},
): PreparedToolCatalog {
  const enabled = snapshot.deferEnabled ?? snapshot.deferredToolNames.size > 0;
  if (!enabled) {
    projections.delete(context);
    const schemas = snapshot.tools.map((tool) => tool.schema);
    return { tools: snapshot.tools, schemas, requestTools: schemas, loaded: new Map(), catalog: new Map(), deferEnabled: false, away: new Map(), warnings: [] };
  }

  const warnings: string[] = [];
  const loaded = loadedToolSchemas(context);
  // Index the recorded versions once per request. A large MCP catalog can have many
  // more definitions than the model has loaded.
  const byContract = new Map<string, LoadedToolSchema>();
  for (const entry of loaded.values()) {
    const key = entry.sourceName + ":" + describeContract(entry.schema).fingerprint;
    if (!byContract.has(key)) byContract.set(key, entry);
  }
  const immediate = snapshot.tools.filter((tool) => !snapshot.deferredToolNames.has(tool.schema.name) && tool.schema.name !== SEARCH_TOOL_NAME);
  const reserved = new Set([SEARCH_TOOL_NAME, ...immediate.map((tool) => tool.schema.name)]);
  const prior = projections.get(context);
  const next = new Map<string, Contract>();
  const catalog: Tool[] = [];
  const sources = new Map<string, string>();
  const entries: ToolCatalogDeltaOrigin["added"][number][] = [];
  for (const tool of snapshot.tools) {
    if (!snapshot.deferredToolNames.has(tool.schema.name)) continue;
    const sourceName = tool.schema.name;
    const contract = describeContract(tool.schema, prior?.get(sourceName));
    next.set(sourceName, contract);
    const digest = contract.fingerprint;
    // A definition the model already holds under this source keeps its wire name; a changed
    // definition gets a versioned name so the recorded one is never rewritten in place.
    const previous = byContract.get(sourceName + ":" + digest);
    const conflict = loaded.has(sourceName) && !previous;
    const name = previous?.schema.name ?? (conflict ? `${sourceName.slice(0, 47)}__v_${digest.slice(0, 12)}` : sourceName);
    if (reserved.has(name) || sources.has(name)) {
      warnings.push(`deferred tool "${sourceName}" omitted: wire name "${name}" collides with another tool`);
      continue;
    }
    const pinned = loaded.get(name);
    if (pinned && pinned !== previous) {
      warnings.push(`deferred tool "${sourceName}" omitted: wire name "${name}" is pinned to a different recorded definition`);
      continue;
    }
    const schema = previous ? describeContract(previous.schema).schema
      : name === sourceName ? contract.schema : Object.freeze({ ...contract.schema, name });
    catalog.push(withSource({
      ...tool,
      schema,
      // Approval rules and actual MCP routing remain owned by the original tool.
      resolve: (args, ctx) => tool.resolve(args, ctx),
    }, sourceName));
    sources.set(name, sourceName);
    entries.push({ name, sourceName, fingerprint: digest });
  }
  projections.set(context, next);
  entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const current = new Map(entries.map((entry) => [entry.name, entry.fingerprint]));

  const away = new Map<string, string>();
  if (snapshot.away?.size) {
    for (const [name, sourceName] of knownToolSources(context)) {
      const reason = current.has(name) ? undefined : snapshot.away.get(sourceName);
      if (reason !== undefined) away.set(name, reason);
    }
  }

  if (options.announce !== false) {
    const { available: announced, unavailable } = announcedTools(context);
    // A loaded name only survives when the recorded contract still matches. Older
    // announcements included description text in their digest, so reuse the name.
    for (const name of loaded.keys()) {
      const digest = current.get(name);
      if (digest !== undefined && announced.has(name)) announced.set(name, digest);
    }
    const added = entries.filter((entry) => announced.get(entry.name) !== entry.fingerprint);
    const removed = [...new Set([
      ...[...announced.keys()].filter((name) => current.get(name) !== announced.get(name)),
      ...[...loaded.keys()].filter((name) => !current.has(name) && !unavailable.has(name)),
    ])].sort();
    if (added.length || removed.length) {
      const isActive = (name: string): boolean => loaded.has(name) && current.has(name);
      // A definition already recorded in history (a reconnect, or a call that outlived
      // compaction) is callable now; only unloaded names need a search.
      const unloaded = added.filter((entry) => !isActive(entry.name));
      const text = announcementText({
        fresh: unloaded.filter((entry) => !unavailable.has(entry.name)).map((entry) => entry.name),
        active: added.filter((entry) => isActive(entry.name)).map((entry) => entry.name),
        readdedUnloaded: unloaded.filter((entry) => unavailable.has(entry.name)).map((entry) => entry.name),
        retiredLoaded: removed.filter((name) => loaded.has(name) && !away.has(name)),
        removedUnloaded: removed.filter((name) => !loaded.has(name) && !away.has(name)),
        away: removed.filter((name) => away.has(name)),
      });
      context.appendMessage(
        { role: "user", content: [{ type: "text", text: `<system-reminder>\n${text}\n</system-reminder>` }], timestamp: Date.now() },
        { kind: "tool_catalog_delta", added, removed },
      );
    }
  }

  const search = buildSearchTool(catalog.map((tool) => tool.schema), sources);
  // A catalog tool executes only once its definition is recorded in history: a SearchTool
  // load point, or a compaction summary carrying it for a surviving call. A bare call to an
  // unloaded name is not evidence — the model guessed, and the executor refused it.
  const active = [...immediate, search, ...catalog.filter((tool) => loaded.has(tool.schema.name))];
  // Old definitions are wire-only. In particular, removing a server must never leave an
  // executable fallback pointing at its retired schema or a replacement implementation.
  const schemas = new Map(immediate.map((tool) => [tool.schema.name, tool.schema]));
  schemas.set(search.schema.name, search.schema);
  for (const entry of loaded.values()) if (!schemas.has(entry.schema.name)) schemas.set(entry.schema.name, entry.schema);
  for (const tool of active) if (!schemas.has(tool.schema.name)) schemas.set(tool.schema.name, tool.schema);
  return {
    tools: active,
    schemas: [...schemas.values()],
    requestTools: [...immediate.map((tool) => tool.schema), search.schema],
    loaded,
    catalog: new Map(catalog.map((tool) => [tool.schema.name, tool.schema])),
    deferEnabled: true,
    away,
    warnings,
  };
}

/**
 * Why a call to `name` cannot execute right now, for the model. Distinguishes a deferred tool
 * whose definition was never loaded (or whose load point was compacted away) from a loaded
 * definition whose source is gone and from a tool that is only away — all look like "unknown tool" to the executor.
 */
export function describeUnknownTool(prepared: PreparedToolCatalog, name: string): string | undefined {
  if (!prepared.deferEnabled) return undefined;
  const schema = prepared.catalog.get(name);
  if (schema !== undefined) {
    let reference = "";
    try {
      reference = ` For reference, its input schema is: ${JSON.stringify(schema.parameters)}`;
    } catch {
      // Unserializable schema: the hint still tells the model how to load the definition.
    }
    return `This tool's schema was not sent to the model: "${name}" is a deferred tool whose definition is not loaded in this conversation (never loaded, or its load point was removed by compaction). `
      + `Load it first: call ${SEARCH_TOOL_NAME} with query "select:${name}", then retry this call.${reference}`;
  }
  const away = prepared.away.get(name);
  if (away !== undefined) return away;
  if (prepared.loaded.has(name)) {
    return `The tool "${name}" is no longer available: its source was removed from this session. Do not call it again.`;
  }
  return undefined;
}
