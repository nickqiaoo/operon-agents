import { SdkHttpError, StreamableHTTPClientTransport, type Client, type OAuthClientProvider,
  type CallToolResult, type Implementation, type Resource, type ServerCapabilities, type Tool } from "@modelcontextprotocol/client";
import { CallToolResultSchema } from "@modelcontextprotocol/core";
import type { McpServerConfig } from "../config/schema.ts";
import { connectMcpClient } from "../mcp/host-client.ts";
import { isTerminalTransportError } from "../mcp/sdk-transport.ts";
import { callToolWithInput, handleServerElicitation, type McpElicitResult } from "./forms.ts";
import {
  MCP_APP_SESSION_META,
  MCP_APP_SESSION_SCOPED,
  MCP_APP_MIME,
  MCP_APP_UI_EXTENSION,
  isRecord,
  mcpAppDisplayModes,
  mcpAppEntrypoints,
  mcpAppResourceUri,
  mcpToolAllowed,
  mcpToolVisible,
  type McpAppAudience,
  type McpAppDeclaredCsp,
  type McpAppDisplayModes,
  type McpAppEntrypoint,
} from "./protocol.ts";

/** A server the host connects to. `key` names it in the pool, the catalog cache and errors. */
export interface McpAppServer {
  readonly key: string;
  readonly config: McpServerConfig;
}

/** The session a call comes from, as the host names it. Sent as is in {@link MCP_APP_SESSION_META}. */
export type McpAppSession = string | number;

export interface McpAppsHostOptions {
  readonly clientInfo?: Implementation;
  /** Shows a form to the person in `session`. Without it, servers asking for input get nothing. */
  readonly elicit?: (session: McpAppSession, params: Record<string, unknown>) => Promise<McpElicitResult>;
  /** The OAuth provider for an http server, resolved at every connect (sign-ins change). */
  readonly oauthProvider?: (server: McpAppServer) => OAuthClientProvider | undefined;
  /** Called when a connection fails to start, before the error propagates (diagnostics). */
  readonly onConnectError?: (server: McpAppServer, error: unknown) => void | Promise<void>;
  /** How long an unused connection stays open. Default 60s. */
  readonly idleMs?: number;
}

export interface McpAppTool {
  readonly name: string;
  readonly uri: string;
  readonly _meta?: Record<string, unknown>;
}

/** What a server offers an App host. */
export interface McpAppCatalog {
  readonly capabilities: ServerCapabilities;
  /** `experimental` and `extensions` capabilities merged (`openai/*`, `io.modelcontextprotocol/ui`, …). */
  readonly extensions: Record<string, unknown>;
  /** Tools the server config allows. */
  readonly tools: Tool[];
  /** Allowed tools that render into a UI resource. */
  readonly appTools: McpAppTool[];
  readonly resources: Resource[];
  /** UI resources: the tools' `ui://` resources and the listed App HTML ones. */
  readonly uris: string[];
  readonly entrypoints: McpAppEntrypoint[];
  readonly displayModes: Record<string, McpAppDisplayModes>;
  /** Declares any MCP Apps surface (UI resources, app-only tools, UI/OpenAI extensions). */
  readonly isApp: boolean;
  /** Declares {@link MCP_APP_SESSION_SCOPED}: one connection serves every session. */
  readonly sessionScoped: boolean;
  /** Part of the listing failed; the catalog is served but not cached. */
  readonly incomplete: boolean;
}

/** An App resource ready to render. The host decides what of the declared CSP to grant. */
export interface McpAppResource {
  readonly html: string;
  readonly csp?: McpAppDeclaredCsp;
  /** `_meta["openai/ui"].permissions` as declared (e.g. `loopbackNetwork`). */
  readonly permissions?: Record<string, unknown>;
  readonly displayModes: McpAppDisplayModes;
  /** The resource's `_meta` (falling back to its listing's). */
  readonly metadata?: Record<string, unknown>;
}

export interface McpAppCallOptions {
  /** The calling session: named in `_meta`, gets forms, and its own connection unless the server is session-scoped. */
  readonly session?: McpAppSession;
  readonly signal?: AbortSignal;
  /** Extra request metadata (e.g. `openai/resource`). */
  readonly meta?: Record<string, unknown>;
  /** Who is calling: the tool must be visible to it. Default `model`. */
  readonly audience?: McpAppAudience;
}

export class McpAppsError extends Error {
  readonly code: "not_found" | "forbidden";
  constructor(code: "not_found" | "forbidden", message: string) {
    super(message);
    this.code = code;
    this.name = "McpAppsError";
  }
}

interface Connection {
  readonly fingerprint: string;
  readonly ready: Promise<Client>;
  active: number;
  idle?: ReturnType<typeof setTimeout>;
  keepAlive?: ReturnType<typeof setTimeout>;
}

interface Discovered extends Omit<McpAppCatalog, "displayModes" | "incomplete"> {
  displayModes: Record<string, McpAppDisplayModes>;
  incomplete: boolean;
}

interface CacheLifetime { expires: number }

function honorTtl(entry: CacheLifetime, result: Record<string, unknown>): void {
  if (typeof result.ttlMs === "number") entry.expires = Math.min(entry.expires, Date.now() + result.ttlMs);
}

interface CachedCatalog extends CacheLifetime {
  readonly fingerprint: string;
  readonly pending: Promise<McpAppCatalog>;
  isApp?: boolean;
}

const UI_CAPABILITY = { mimeTypes: [MCP_APP_MIME] };

/**
 * The client side of MCP Apps for a host: one pooled connection per server, its App catalog, UI
 * resources, and tool calls from the model or from an App on behalf of a session.
 *
 * Connections: an App server that declares {@link MCP_APP_SESSION_SCOPED} is shared by every
 * session (each call names its session in `_meta`); any other App server gets a private
 * connection per session, so state it keeps per connection never crosses sessions, and
 * its server-initiated forms go to that session. Calls without a session, and non-App
 * servers, use the server's shared connection. Unused connections close after `idleMs`.
 */
export class McpAppsHost {
  private readonly pool = new Map<string, Connection>();
  private readonly catalogs = new Map<string, CachedCatalog>();
  // Calls need only the tool inventory, including when UI resources cannot be read.
  private readonly inventories = new Map<string, { fingerprint: string; pending: Promise<Tool[]>; expires: number }>();
  private readonly options: McpAppsHostOptions;

  constructor(options: McpAppsHostOptions = {}) {
    this.options = options;
  }

  /** The server's tools (cached until the config changes or the server says they changed). */
  tools(server: McpAppServer): Promise<Tool[]> {
    const key = server.key;
    const fingerprint = fingerprintOf(server);
    const cached = this.inventories.get(key);
    if (cached?.fingerprint === fingerprint && Date.now() < cached.expires) return cached.pending;
    const pending = this.withClient(server, async (client) => {
      if (!client.getServerCapabilities()?.tools) return [];
      const result = await client.listTools();
      honorTtl(entry, result);
      return result.tools;
    });
    const entry = { fingerprint, pending, expires: Infinity };
    this.inventories.set(key, entry);
    void pending.catch(() => {
      if (this.inventories.get(key) === entry) this.inventories.delete(key);
    });
    return pending;
  }

  /** The server's App catalog (cached like {@link tools}; an incomplete one is not cached). */
  catalog(server: McpAppServer): Promise<McpAppCatalog> {
    const key = server.key;
    const fingerprint = fingerprintOf(server);
    const cached = this.catalogs.get(key);
    if (cached?.fingerprint === fingerprint && Date.now() < cached.expires) return cached.pending;
    const entry: CachedCatalog = {
      fingerprint, expires: Infinity,
      pending: this.withClient(server, async (client) => {
        const catalog = await this.discover(client, server, entry);
        const modes = await Promise.all(
          catalog.uris.map(async (uri) => [uri, await resourceModes(client, catalog, uri, entry)] as const),
        );
        catalog.displayModes = Object.fromEntries(modes);
        return catalog;
      }),
    };
    this.catalogs.set(key, entry);
    void entry.pending.then(
      (catalog) => {
        if (!catalog.incomplete) entry.isApp = catalog.isApp;
        else if (this.catalogs.get(key) === entry) this.catalogs.delete(key);
      },
      () => {
        if (this.catalogs.get(key) === entry) this.catalogs.delete(key);
      },
    );
    return entry.pending;
  }

  /** Whether the server is an App, once a complete catalog said so; `undefined` before that. */
  isApp(server: McpAppServer): boolean | undefined {
    const cached = this.catalogs.get(server.key);
    return cached?.fingerprint === fingerprintOf(server) && Date.now() < cached.expires ? cached.isApp : undefined;
  }

  /** Lists tools uncached — for checks that must reach the server (a sign-in still valid). */
  async probe(server: McpAppServer): Promise<void> {
    await this.withClient(server, (client) => client.listTools(undefined, { cacheMode: "refresh" }));
  }

  /**
   * Calls a tool the server config allows and `audience` may see. An unavailable tool is an error
   * result, not a throw (the model reads it). Input the server asks for goes to `session`'s forms.
   */
  async callTool(
    server: McpAppServer,
    name: string,
    args: Record<string, unknown> | null,
    options: McpAppCallOptions = {},
  ): Promise<CallToolResult> {
    const { session, signal } = options;
    const audience = options.audience ?? "model";
    // Only a call on behalf of a session needs to know what kind of server this is.
    const catalog = session !== undefined ? await this.catalog(server).catch(() => undefined) : undefined;
    const app = catalog?.isApp === true;
    const privateSession = app && catalog?.sessionScoped !== true ? session : undefined;
    const meta = {
      ...options.meta,
      ...(app && session !== undefined ? { [MCP_APP_SESSION_META]: session } : {}),
    };
    const hasMeta = Object.keys(meta).length > 0;
    const elicit = this.options.elicit;
    return this.withClient(
      server,
      async (client) => {
        // Checked against a fresh inventory again if an expired session had to be reinitialized.
        const tools = await this.tools(server);
        if (!tools.some((tool) => tool.name === name && mcpToolAllowed(server.config, name) && mcpToolVisible(tool._meta, audience))) {
          return { content: [{ type: "text", text: `Tool "${name}" is not available on ${server.key}.` }], isError: true };
        }
        const timeout = server.config.toolTimeoutMs;
        if (session !== undefined && elicit !== undefined) {
          return callToolWithInput(client, name, args, (params) => elicit(session, params), {
            ...(signal !== undefined ? { signal } : {}),
            ...(timeout !== undefined ? { timeout } : {}),
            ...(hasMeta ? { meta } : {}),
          });
        }
        return CallToolResultSchema.parse(
          await client.callTool(
            { name, ...(args !== null ? { arguments: args } : {}), ...(hasMeta ? { _meta: meta } : {}) },
            { ...(signal !== undefined ? { signal } : {}), ...(timeout !== undefined ? { timeout } : {}) },
          ),
        );
      },
      true,
      privateSession,
    );
  }

  /** Reads one of the server's UI resources. */
  async readResource(server: McpAppServer, uri: string): Promise<McpAppResource> {
    return this.withClient(server, async (client) => {
      const catalog = await this.catalog(server);
      if (!catalog.uris.includes(uri)) throw new McpAppsError("not_found", "Unknown UI resource on this server");
      const result = await client.readResource({ uri });
      const item = result.contents.find((content) => content.uri === uri && content.mimeType === MCP_APP_MIME);
      if (item === undefined) throw new Error("Expected an MCP App HTML resource");
      const listing = catalog.resources.find((resource) => resource.uri === uri);
      const uiMeta = asRecord(item._meta?.ui) ?? asRecord(listing?._meta?.ui);
      const openaiMeta = asRecord(item._meta?.["openai/ui"]) ?? asRecord(listing?._meta?.["openai/ui"]);
      const rawCsp = asRecord(uiMeta?.csp);
      const permissions = asRecord(openaiMeta?.permissions);
      const metadata = item._meta ?? listing?._meta;
      return {
        html: "text" in item ? item.text : Buffer.from(item.blob, "base64").toString("utf8"),
        ...(rawCsp !== undefined
          ? {
              csp: {
                ...(rawCsp.resourceDomains !== undefined ? { resourceDomains: rawCsp.resourceDomains } : {}),
                ...(rawCsp.connectDomains !== undefined ? { connectDomains: rawCsp.connectDomains } : {}),
                ...(rawCsp.frameDomains !== undefined ? { frameDomains: rawCsp.frameDomains } : {}),
              },
            }
          : {}),
        ...(permissions !== undefined ? { permissions } : {}),
        displayModes: catalog.displayModes[uri] ?? mcpAppDisplayModes(undefined),
        ...(metadata !== undefined ? { metadata } : {}),
      };
    });
  }

  /** Drops the server's catalog and connections; the next use reconnects (after a sign-in change, say). */
  invalidate(key: string): void {
    this.inventories.delete(key);
    this.catalogs.delete(key);
    for (const [poolKey, entry] of this.pool) if (poolKey === key || poolKey.startsWith(key + "\0")) this.retire(poolKey, entry);
  }

  /** Drops every catalog and connection. */
  reset(): void {
    this.inventories.clear();
    this.catalogs.clear();
    for (const [key, entry] of this.pool) this.retire(key, entry);
  }

  private async discover(client: Client, server: McpAppServer, entry: CacheLifetime): Promise<Discovered> {
    const capabilities = client.getServerCapabilities() ?? {};
    const [toolList, resourceList] = await Promise.allSettled([
      this.tools(server),
      capabilities.resources
        ? client.listResources().then(result => {
            honorTtl(entry, result);
            return result.resources;
          })
        : Promise.resolve([]),
    ]);
    entry.expires = Math.min(entry.expires, this.inventories.get(server.key)?.expires ?? 0);
    // A read-only UI server may implement resources/read without resources/list. A failed inventory
    // must never make an unknown server look like a plain one.
    const incomplete = toolList.status === "rejected" || resourceList.status === "rejected";
    const all = toolList.status === "fulfilled" ? toolList.value : [];
    const resources = resourceList.status === "fulfilled" ? resourceList.value : [];
    const tools = all.filter((tool) => mcpToolAllowed(server.config, tool.name));
    const appTools = tools.flatMap((tool) => {
      const uri = mcpAppResourceUri(tool._meta);
      return uri !== undefined ? [{ name: tool.name, uri, ...(tool._meta !== undefined ? { _meta: tool._meta } : {}) }] : [];
    });
    const uris = [
      ...new Set([
        ...appTools.map((tool) => tool.uri),
        ...resources
          .filter((resource) => resource.uri.startsWith("ui://") && (!resource.mimeType || resource.mimeType === MCP_APP_MIME))
          .map((resource) => resource.uri),
      ]),
    ];
    const entrypoints = appTools.flatMap((tool) => mcpAppEntrypoints(tool.name, tool.uri, tool._meta));
    const extensions: Record<string, unknown> = {
      ...asRecord(capabilities.experimental),
      ...asRecord((capabilities as { extensions?: unknown }).extensions),
    };
    const isApp =
      uris.length > 0 ||
      all.some((tool) => !mcpToolVisible(tool._meta, "model")) ||
      Object.keys(extensions).some((name) => name === MCP_APP_UI_EXTENSION || name.startsWith("openai/"));
    return {
      capabilities,
      extensions,
      tools,
      appTools,
      resources,
      uris,
      entrypoints,
      displayModes: {},
      isApp,
      sessionScoped: extensions[MCP_APP_SESSION_SCOPED] !== undefined,
      incomplete,
    };
  }

  private async open(server: McpAppServer, session: McpAppSession | undefined): Promise<Client> {
    const elicit = this.options.elicit;
    // Forms (either kind) are declared only where they can reach a person: a private connection.
    const forms = session !== undefined && elicit !== undefined;
    const oauthProvider = this.options.oauthProvider?.(server);
    try {
      return await connectMcpClient({
        name: server.key,
        config: server.config,
        ...(this.options.clientInfo !== undefined ? { clientInfo: this.options.clientInfo } : {}),
        capabilities: {
          ...(forms ? { elicitation: { form: {} } } : {}),
          extensions: { [MCP_APP_UI_EXTENSION]: UI_CAPABILITY, ...(forms ? { "openai/elicitation": { form: {} } } : {}) },
          experimental: { [MCP_APP_UI_EXTENSION]: UI_CAPABILITY },
        } as Record<string, unknown>,
        ...(oauthProvider !== undefined ? { oauthProvider } : {}),
        setup: (client) => {
          if (forms) handleServerElicitation(client, (params) => elicit(session, params));
        },
      });
    } catch (error) {
      await this.options.onConnectError?.(server, error);
      throw error;
    }
  }

  private retire(key: string, entry: Connection): void {
    if (this.pool.get(key) === entry) this.pool.delete(key);
    clearTimeout(entry.idle);
    clearTimeout(entry.keepAlive);
    if (!entry.active) {
      void entry.ready
        .then((client) => {
          client.onclose = undefined;
          return client.close();
        })
        .catch(() => {});
    }
  }

  private async withClient<T>(
    server: McpAppServer,
    fn: (client: Client) => Promise<T>,
    retryExpired = true,
    session?: McpAppSession,
  ): Promise<T> {
    const key = session !== undefined ? `${server.key}\0${session}` : server.key;
    const fingerprint = fingerprintOf(server);
    let entry = this.pool.get(key);
    if (entry !== undefined && entry.fingerprint !== fingerprint) {
      this.retire(key, entry);
      entry = undefined;
    }
    if (entry === undefined) {
      const current: Connection = { fingerprint, ready: this.open(server, session), active: 0 };
      entry = current;
      this.pool.set(key, current);
      this.watch(server, key, current);
    }
    clearTimeout(entry.idle);
    entry.active++;
    try {
      const client = await entry.ready;
      try {
        return await fn(client);
      } catch (error) {
        // A Streamable HTTP session the server expired: reconnect once.
        const expired =
          client.transport instanceof StreamableHTTPClientTransport &&
          client.transport.sessionId !== undefined &&
          error instanceof SdkHttpError &&
          error.status === 404;
        if (!expired) throw error;
        if (this.pool.get(key) === entry) this.invalidate(server.key);
        if (!retryExpired) throw error;
        return this.withClient(server, fn, false, session);
      }
    } finally {
      if (--entry.active === 0) {
        const current = entry;
        if (this.pool.get(key) !== current) this.retire(key, current);
        else current.idle = setTimeout(() => this.retire(key, current), this.options.idleMs ?? 60_000).unref();
      }
    }
  }

  private watch(server: McpAppServer, key: string, current: Connection): void {
    void current.ready
      .then((client) => {
        const disconnected = () => {
          if (this.pool.get(key) === current) this.invalidate(server.key);
        };
        client.onclose = disconnected;
        client.onerror = (error) => {
          if (server.config.transport === "http" && isTerminalTransportError(error)) disconnected();
        };
        const interval = server.config.keepAliveIntervalMs;
        if (interval !== undefined && client.getProtocolEra() === "legacy") {
          const schedulePing = () => {
            if (this.pool.get(key) !== current) return;
            current.keepAlive = setTimeout(() => {
              const timeout = server.config.keepAliveTimeoutMs;
              void client.ping(timeout !== undefined ? { timeout } : undefined).then(schedulePing, disconnected);
            }, interval).unref();
          };
          schedulePing();
        }
        const changed = () => {
          if (this.pool.get(key) === current) this.catalogs.delete(server.key);
        };
        client.setNotificationHandler("notifications/resources/list_changed", changed);
        client.setNotificationHandler("notifications/tools/list_changed", () => {
          if (this.pool.get(key) === current) this.inventories.delete(server.key);
          changed();
        });
        if (client.getProtocolEra() === "modern") {
          const caps = client.getServerCapabilities();
          if (caps?.tools?.listChanged || caps?.resources?.listChanged) {
            void client.listen({ toolsListChanged: caps.tools?.listChanged, resourcesListChanged: caps.resources?.listChanged })
              .then(sub => sub.closed.then(reason => { if (reason === "remote") disconnected(); }), disconnected);
          }
        }
      })
      .catch(() => this.retire(key, current));
  }
}

function fingerprintOf(server: McpAppServer): string {
  return JSON.stringify(server.config);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

async function resourceModes(client: Client, catalog: Discovered, uri: string, entry: CacheLifetime): Promise<McpAppDisplayModes> {
  const listed = catalog.resources.find((resource) => resource.uri === uri);
  if (listed?._meta?.["openai/ui"] !== undefined) return mcpAppDisplayModes(listed._meta);
  // Some servers put display modes only on the resources/read contents.
  try {
    const result = await client.readResource({ uri });
    honorTtl(entry, result);
    return mcpAppDisplayModes(result.contents.find((content) => content.uri === uri && content.mimeType === MCP_APP_MIME)?._meta);
  } catch {
    catalog.incomplete = true;
    return mcpAppDisplayModes(undefined);
  }
}
