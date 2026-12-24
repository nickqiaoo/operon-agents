import { ToolAccesses, type RunContext, type Tool, type ToolPlan, type ToolResult } from "../index.ts";
import { executeMcpTool } from "./execution.ts";
import { isToolSuspendSignal } from "../conversation/interruption.ts";
import type { McpSessionRuntime } from "./session-service.ts";
import type { MCPServer } from "./server.ts";
import { allowsMcpTool, applyMcpToolFilter, type MCPToolFilter } from "./filter.ts";
import type { ToolProvider } from "../index.ts";
import { isMcpToolOf, qualifyMcpToolName } from "../tool/mcp-naming.ts";
import { mcpResultToContent } from "./output.ts";
import type { MCPTool } from "./types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asArgs(raw: unknown): Record<string, unknown> | null {
  return raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
}

async function defaultErrorText(server: MCPServer, toolName: string, error: unknown): Promise<string> {
  if (server.errorFunction === null) throw error;
  if (server.errorFunction) return server.errorFunction({ error, toolName, serverName: server.name });
  return `MCP tool "${toolName}" on server "${server.name}" failed: ${error instanceof Error ? error.message : String(error)}`;
}

/** How the tools of one server are called, for the session that offers them. */
export interface McpToolCallOptions {
  /** @internal Session context resolved at execution, including for pooled connections. */
  readonly runtime?: () => McpSessionRuntime | undefined;
  /**
   * Sent as `_meta` with every call. Core never reads it: it is how a host tells its own servers
   * which of its sessions (or users, or tenants) is calling, per call, so sessions that differ only
   * in that can still share one connection.
   */
  readonly callMeta?: Readonly<Record<string, unknown>>;
  /** @internal The connection that replaced this one, if there is one. `now`: the server is known to
   *  be there, so bring a scheduled reconnect forward. */
  readonly renew?: (signal: AbortSignal, now: boolean) => Promise<MCPServer | undefined>;
}

/** A title or description refresh is cosmetic. A change in advertised side effects retires the old
 *  definition even if the server kept the same input schema. */
function executionVersionOf(def: MCPTool): string | undefined {
  const hints = isRecord(def.annotations) ? def.annotations : {};
  const version = typeof def.version === "string" || typeof def.version === "number" ? def.version : undefined;
  const effects = [hints.readOnlyHint, hints.destructiveHint, hints.idempotentHint, hints.openWorldHint];
  const semantics = [version, ...effects.map((value) => typeof value === "boolean" ? value : undefined)];
  return semantics.some((value) => value !== undefined) ? JSON.stringify(semantics) : undefined;
}

export function wrapMcpTool(server: MCPServer, def: MCPTool, options: McpToolCallOptions = {}): Tool {
  const qualifiedName = qualifyMcpToolName(server.name, def.name);
  const rawName = def.name;
  const executionVersion = executionVersionOf(def);
  const ui = isRecord(def._meta) ? def._meta.ui : undefined;
  const hasAppResource = isRecord(ui) && typeof ui.resourceUri === "string" && ui.resourceUri.length > 0;
  const meta = options.callMeta !== undefined ? { ...options.callMeta } : undefined;
  const { renew } = options;
  // What was approved is this tool: the call is not repeated on one with other side effects.
  const renewed = renew && (async (signal: AbortSignal, now: boolean): Promise<MCPServer | undefined> => {
    const next = await renew(signal, now);
    const offered = (await next?.listTools())?.find((tool) => tool.name === rawName);
    return offered !== undefined && executionVersionOf(offered) === executionVersion ? next : undefined;
  });
  return {
    schema: {
      name: qualifiedName,
      ...(executionVersion !== undefined ? { executionVersion } : {}),
      description: def.description ?? `MCP tool "${rawName}" from server "${server.name}".`,
      parameters: (def.inputSchema as Record<string, unknown>) ?? { type: "object", properties: {} },
      ...(isRecord(def.outputSchema) ? { outputSchema: def.outputSchema } : {}),
    },
    resolve: (rawArgs): ToolPlan => {
      const args = asArgs(rawArgs);
      return {
        approvalRule: qualifiedName,
        // MCP side effects are opaque → serialize against everything (conservative).
        accesses: ToolAccesses.all(),
        display: { kind: "mcp_call", title: qualifiedName, detail: def.description },
        run: async (ctx): Promise<ToolResult> => {
          try {
            // An earlier call of the same step may have found the connection gone.
            const live = server.connected ? server : await renewed?.(ctx.signal, false) ?? server;
            const result = await executeMcpTool(live, rawName, args, {
              meta, onProgress: ({ progress, total, message }) =>
                ctx.output.progress({ kind: "progress", text: message, ...(total && total > 0 ? { percent: Math.min(100, progress / total * 100) } : {}) }),
            }, ctx, options.runtime?.(), renewed && ((signal) => renewed(signal, true)));
            const { content, isError } = mcpResultToContent(result, qualifiedName);
            return {
              content, isError,
              ...(result.structuredContent !== undefined ? { structured: result.structuredContent } : {}),
              ...(hasAppResource ? { details: { mcpResult: result } } : {}),
            };
          } catch (error) {
            if (isToolSuspendSignal(error) || ctx.signal.aborted) throw error;
            const text = await defaultErrorText(server, rawName, error);
            return { content: [{ type: "text", text }], isError: true };
          }
        },
      };
    },
  };
}

/** Whether a host's allow or block list is what keeps a tool out. It can only be known by its wire name here. */
export function hiddenByFilter(serverName: string, filter: MCPToolFilter | undefined, name: string): boolean {
  if (filter === undefined || typeof filter === "function") return false;
  const { allowedToolNames, blockedToolNames } = filter;
  const listed = (names: readonly string[]) => names.find((tool) => qualifyMcpToolName(serverName, tool) === name);
  if (allowedToolNames && listed(allowedToolNames) === undefined) return true;
  const blocked = blockedToolNames && listed(blockedToolNames);
  return blocked !== undefined && !allowsMcpTool(filter, blocked);
}

export function mcpToolProvider(server: MCPServer, options: McpToolCallOptions = {}): ToolProvider {
  const wrappers = new WeakMap<MCPTool, Tool>();
  return {
    id: `mcp:${server.name}`,
    listTools: async (ctx: RunContext): Promise<readonly Tool[]> => {
      if (!server.connected) return [];
      const raw = await server.listTools();
      const filtered = await applyMcpToolFilter(server.toolFilter, raw, { serverName: server.name, ctx });
      return filtered.map(def => {
        let tool = wrappers.get(def);
        if (!tool) {
          tool = wrapMcpTool(server, def, options);
          wrappers.set(def, tool);
        }
        return tool;
      });
    },
    whyMissing: async (name) => {
      if (!isMcpToolOf(server.name, name) || hiddenByFilter(server.name, server.toolFilter, name)) return undefined;
      if (!server.connected) return `MCP server "${server.name}" is not connected, so "${name}" cannot be called now.`;
      const offered = (await server.listTools()).some((tool) => qualifyMcpToolName(server.name, tool.name) === name);
      return offered ? undefined : `MCP server "${server.name}" is connected but does not offer "${name}" any more. Do not call it again.`;
    },
  };
}
