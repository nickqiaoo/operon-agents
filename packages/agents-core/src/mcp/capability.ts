import { BoundaryInjector, type Capability, type SessionContext, type InjectionContext, type InjectionResult } from "../index.ts";
import { McpSessionRuntime, subscriptionTools, type McpRuntimeOptions } from "./session-service.ts";
import type { McpStatusListener, McpServerView } from "./manager.ts";
import type { MCPServer } from "./server.ts";
import { hasResources } from "./server.ts";
import { mcpToolProvider, type McpToolCallOptions } from "./provider.ts";

export interface MCPCapabilityOptions extends McpToolCallOptions {
  readonly injectResources?: boolean;
  readonly sessionOptions?: McpRuntimeOptions;
  readonly ownerKey?: string;
}

interface CollectedResource {
  readonly server: string;
  readonly uri: string;
  readonly name?: string;
  readonly mimeType?: string;
}

class McpResourcesInjector extends BoundaryInjector {
  readonly id = "mcp_resources";
  private readonly getResources: () => readonly CollectedResource[];

  constructor(getResources: () => readonly CollectedResource[]) {
    super();
    this.getResources = getResources;
  }

  protected getInjection(ctx: InjectionContext): InjectionResult | null {
    if (this.restoreInjectedAt(ctx, ["mcp_resources"])) return null;
    const resources = this.getResources();
    if (resources.length === 0) return null;
    const lines = ["Available MCP resources (read via the server's resource tools):"];
    for (const r of resources) {
      lines.push(`- ${r.uri}${r.name ? ` (${r.name})` : ""}${r.mimeType ? ` [${r.mimeType}]` : ""} — server "${r.server}"`);
    }
    return { text: lines.join("\n"), variant: "mcp_resources" };
  }
}

/**
 * MCP servers the caller BUILT, rather than configured: for an `MCPServer` implementation that no
 * `McpServerConfig` can describe — in-process, a custom protocol, a test double. The instances are
 * yours; connecting them at session open and closing them at session close is this capability's
 * job (see `connectAll` / `closeAll`).
 *
 * Unlike a configuration, a custom instance cannot be rebuilt on reconnect. It exposes
 * the same session view, with duplicate names rejected before any connections open.
 */
export function mcpCapability(servers: readonly MCPServer[], options: MCPCapabilityOptions = {}): Capability {
  let resources: CollectedResource[] = [];
  const byName = new Map(servers.map(server => [server.name, server]));
  if (byName.size !== servers.length) throw new Error("Duplicate MCP server name");
  let runtime: McpSessionRuntime | undefined;
  const listeners = new Set<McpStatusListener>();
  const view = (server: MCPServer): McpServerView => ({
    name: server.name, transport: "custom", status: server.connected ? "connected" : "failed",
  });
  const callOptions = { callMeta: options.callMeta, runtime: () => runtime };
  const capability: Capability = {
    name: "mcp",
    toolProviders: [
      ...servers.map(server => mcpToolProvider(server, callOptions)),
      ...(options.sessionOptions?.approveSubscription
        ? [{ id: "mcp-events", listTools: async () => runtime ? subscriptionTools(runtime) : [] }] : []),
    ],
    ...(options.injectResources ? { injectors: [new McpResourcesInjector(() => resources)] } : {}),
    get service() { return runtime?.service; },
    openSession: async ctx => {
      await connectAll(ctx);
      runtime = new McpSessionRuntime(ctx, {
        current: name => byName.get(name),
        list: () => servers.map(view),
        listTools: async name => byName.get(name)?.listTools() ?? [],
        reconnect: async () => { throw new Error("Cannot rebuild a custom MCP server"); },
        onStatusChange: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      }, options.sessionOptions, options.ownerKey);
      await runtime.open();
    },
    closeSession: async () => { await runtime?.close(); await closeAll(); },
  };

  // Connect every server in parallel, fault-isolated — session open would otherwise cost
  // the SUM of each server's startup (matching `mcpServersCapability`, which already does).
  async function connectAll(ctx: SessionContext): Promise<void> {
    {
      const events = ctx.events;
      const perServer = await Promise.all(
        servers.map(async (server): Promise<readonly CollectedResource[]> => {
          try {
            await server.connect();
          } catch (error) {
            const tail = server.stderrSnapshot?.().trimEnd();
            const base = error instanceof Error ? error.message : String(error);
            events?.emit({
              type: "warning",
              address: "main",
              sessionId: ctx.sessionId,
              message: `MCP server "${server.name}" failed to connect: ${base}${tail ? `\nstderr: ${tail}` : ""}`,
            });
            return [];
          }
          // Watch for a self-initiated drop after a clean connect (subprocess crash / HTTP
          // give-up): warn so the user knows the server's tools have gone absent mid-session.
          server.onUnexpectedClose?.((reason) => {
            for (const listener of listeners) listener(view(server));
            const parts = [`MCP server "${server.name}" closed unexpectedly`];
            if (reason.error !== undefined) parts.push(reason.error.message);
            if (reason.stderr !== undefined && reason.stderr.length > 0) parts.push(`stderr: ${reason.stderr.trimEnd()}`);
            events?.emit({ type: "warning", address: "main", sessionId: ctx.sessionId, message: parts.join("\n") });
          });
          if (!options.injectResources || !hasResources(server)) return [];
          try {
            const list = await server.listResources();
            return list.resources.map((r) => ({
              server: server.name,
              uri: r.uri,
              ...(r.name !== undefined ? { name: r.name } : {}),
              ...(r.mimeType !== undefined ? { mimeType: r.mimeType } : {}),
            }));
          } catch {
            // resources are optional context; a failure here never blocks tools.
            return [];
          }
        }),
      );
      // Flattened in `servers` order, so the injected listing doesn't reshuffle per run.
      resources = perServer.flat();
    }
  }

  async function closeAll(): Promise<void> {
    for (const server of [...servers].reverse()) {
      try {
        await server.close();
      } catch {
        // best-effort teardown; the scope already guards dispose failures.
      }
    }
  }

  return capability;
}
