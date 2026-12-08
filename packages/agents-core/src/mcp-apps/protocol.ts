/**
 * MCP Apps (`io.modelcontextprotocol/ui`, plus the OpenAI MCP Extensions it is usually paired
 * with): the wire names a host reads and the small parsers over them. Pure — nothing here
 * connects or holds state.
 */

/** The MIME type of an App's HTML resource. */
export const MCP_APP_MIME = "text/html;profile=mcp-app";
/** The client capability (under `extensions`) a host declares to receive App resources. */
export const MCP_APP_UI_EXTENSION = "io.modelcontextprotocol/ui";

/**
 * Request metadata naming the session a call comes from. The host sets it on every call to
 * an App server; a server serving many sessions from one process keys its state by it.
 */
export const MCP_APP_SESSION_META = "operon/sessionId";

/**
 * Server capability (under `capabilities.extensions`): the server keeps per-session state
 * keyed by {@link MCP_APP_SESSION_META}, so the host shares one connection across sessions
 * instead of opening a private one per session. Such a server asks for input only through
 * `input_required` results: a server-initiated `elicitation/create` cannot be tied to a
 * session on a shared connection. Same idea as Codex's `codex/connection-lease`, keyed by
 * the session the host already names.
 */
export const MCP_APP_SESSION_SCOPED = "operon/sessionScoped";

export type McpAppAudience = "app" | "model";

export type McpAppEntrypoint = { tool: string; uri: string } & (
  | { type: "global" | "thread" }
  | { type: "file"; extensions: string[] }
);

export interface McpAppDisplayModes {
  availableDisplayModes: string[];
  preferredDisplayMode?: string;
}

/** The CSP domains an App resource declares (`_meta.ui.csp`), as declared. */
export interface McpAppDeclaredCsp {
  resourceDomains?: unknown;
  connectDomains?: unknown;
  frameDomains?: unknown;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

/** Whether a tool is offered to the model or to the App (`_meta.ui.visibility`; default both). */
export function mcpToolVisible(meta: unknown, audience: McpAppAudience): boolean {
  const visibility = recordOf(recordOf(meta)?.ui)?.visibility;
  return visibility === undefined || (Array.isArray(visibility) && visibility.includes(audience));
}

/** The `ui://` resource a tool renders into (`_meta.ui.resourceUri`). */
export function mcpAppResourceUri(meta: unknown): string | undefined {
  const uri = recordOf(recordOf(meta)?.ui)?.resourceUri;
  return typeof uri === "string" && uri.startsWith("ui://") ? uri : undefined;
}

/** A server config's own tool filter (`allowedTools` / `blockedTools`). */
export function mcpToolAllowed(
  config: { readonly allowedTools?: readonly string[] | undefined; readonly blockedTools?: readonly string[] | undefined },
  name: string,
): boolean {
  return !config.blockedTools?.includes(name) && (config.allowedTools === undefined || config.allowedTools.includes(name));
}

/** Display modes from an `openai/ui` block (default: inline only). */
export function mcpAppDisplayModes(meta: unknown): McpAppDisplayModes {
  const ui = recordOf(recordOf(meta)?.["openai/ui"]);
  const available = ui?.availableDisplayModes;
  return {
    availableDisplayModes: Array.isArray(available)
      ? available.filter((x): x is string => typeof x === "string")
      : ["inline"],
    ...(typeof ui?.preferredDisplayMode === "string" ? { preferredDisplayMode: ui.preferredDisplayMode } : {}),
  };
}

/** Entry points a tool declares (`_meta["openai/ui"].entrypoints`). */
export function mcpAppEntrypoints(tool: string, uri: string, meta: unknown): McpAppEntrypoint[] {
  const declared = recordOf(recordOf(meta)?.["openai/ui"])?.entrypoints;
  if (!Array.isArray(declared)) return [];
  const out: McpAppEntrypoint[] = [];
  for (const value of declared) {
    const entry = recordOf(value);
    if (entry?.type === "global" || entry?.type === "thread") {
      out.push({ tool, uri, type: entry.type });
    } else if (entry?.type === "file" && Array.isArray(entry.extensions)) {
      out.push({ tool, uri, type: "file", extensions: entry.extensions.filter((x): x is string => typeof x === "string") });
    }
  }
  return out;
}
