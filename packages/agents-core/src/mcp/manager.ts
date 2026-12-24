import { TransportMCPServer } from "./server.ts";
import { httpTransport, mcpStdioTransport } from "./sdk-transport.ts";
import { hiddenByFilter, mcpToolProvider, type McpToolCallOptions } from "./provider.ts";
import { isMcpToolOf, qualifyMcpToolName } from "../tool/mcp-naming.ts";
import { createMcpAuthTool } from "./auth-tool.ts";
import { McpSessionRuntime, subscriptionTools, type McpRuntimeOptions } from "./session-service.ts";
import { createHash } from "node:crypto";
import type { MCPServer } from "./server.ts";
import type { MCPTool, MCPTransport } from "./types.ts";
import type { MCPToolFilterStatic } from "./filter.ts";
import type { McpOAuthClientSettings, McpOAuthService } from "./oauth/index.ts";
import type { FetchLike, OAuthClientProvider } from "@modelcontextprotocol/client";
import type { Capability, SessionContext, RunContext, Tool, ToolProvider } from "../index.ts";
import type { EventSink } from "../events/index.ts";
import { McpServerConfigSchema, type McpServerConfig } from "../config/schema.ts";
import type { McpCredential, McpCredentialProvider, McpCredentialRequest } from "./credentials.ts";

export type McpServerStatus = "pending" | "connected" | "failed" | "disabled" | "needs-auth";

/** How a server is reached. `stdio` is a CHILD PROCESS of the host; `http` is a network call. */
export type McpTransportKind = "stdio" | "http" | "custom";

/**
 * Raised when a configured server asks for a transport its host does not offer.
 *
 * The case this exists for is `stdio` on a server host. An stdio server is not reached over a
 * wire at all: it is spawned as a child of whatever process holds the MCP client — the harness —
 * and so it stays on THAT process's environment even when every tool the session runs has been
 * pushed out to a sandbox. On a single-tenant local host that is exactly right. On a server it
 * is four problems at once:
 *
 *  - LIFECYCLE. `HarnessInfrastructure.mcpServers` is "one set of connections per process", which holds
 *    inside one process and stops holding the moment the server runs as more than one replica:
 *    each replica spawns its own children, and a rolling restart takes them with it.
 *  - FAULT DOMAIN. A leaking or crashing `npx`-launched server takes down a process that is
 *    carrying every other tenant's sessions.
 *  - CREDENTIALS. stdio secrets travel in `config.env` — process environment, which has no
 *    tenant boundary. The http path has `McpOAuthService` and a swappable credential store
 *    precisely because it was designed for that boundary; stdio has no counterpart.
 *  - ISOLATION. A host that moved execution into a sandbox did so to contain it. An stdio
 *    server reopens an unsandboxed execution surface beside it, one that reads the HOST's disk
 *    rather than the workspace the agent's own tools operate on.
 *
 * So this is a host-declared admission rule, not a kernel prohibition. A single-tenant
 * self-deployment is a legitimate case, and there stdio is no worse than it is in a CLI. The
 * host states which transports it is willing to run; core refuses the rest, by name.
 */
export class McpTransportNotPermittedError extends Error {
  readonly serverName: string;
  readonly transport: McpTransportKind;
  readonly allowed: readonly McpTransportKind[];

  constructor(serverName: string, transport: McpTransportKind, allowed: readonly McpTransportKind[]) {
    super(
      `MCP server "${serverName}" asks for the "${transport}" transport, which this host does not ` +
        `run (allowed: ${allowed.join(", ")}). ` +
        (transport === "stdio"
          ? `An stdio server is spawned as a child of this process, on this machine — and "stdio" ` +
            `is also what a config with no \`transport\` field defaults to. Point it at an http ` +
            `server, disable it with \`enabled: false\`, or leave it out of this host's configuration.`
          : `Configure it with one of the allowed transports.`),
    );
    this.name = "McpTransportNotPermittedError";
    this.serverName = serverName;
    this.transport = transport;
    this.allowed = allowed;
  }
}

/** The `ToolProvider.id` a server's provider carries — `mcp:<server name>`, unsanitized. */
function mcpProviderId(serverName: string): string {
  return `mcp:${serverName}`;
}

export interface McpServerView {
  /** Negotiated by this connection. Absent for custom transports without protocol discovery. */
  readonly protocolVersion?: string;
  readonly extensions?: readonly string[];
  readonly name: string;
  readonly transport: McpTransportKind;
  readonly status: McpServerStatus;
  readonly error?: string;
}

export type McpStatusListener = (view: McpServerView) => void;

export interface ReconnectPolicy {
  readonly maxRetries: number;
  readonly initialDelayMs: number;
  readonly maxDelayMs: number;
  readonly factor: number;
}

/** What an http server gets unless the host says otherwise ({@link McpServersCapabilityOptions.reconnectPolicy}). */
export const DEFAULT_RECONNECT_POLICY: ReconnectPolicy = {
  maxRetries: 5,
  initialDelayMs: 1000,
  maxDelayMs: 30_000,
  factor: 2,
};

export interface KeepAlivePolicy {
  readonly intervalMs: number;
  readonly timeoutMs?: number;
}

export interface McpTimer {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

// Neither a retry nor a ping is a reason to keep the process alive.
const REAL_TIMER: McpTimer = {
  setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const DEFAULT_CACHE_TOOLS = true;

/** `credential` is what an {@link McpCredentialProvider} gave for this connect, if anything. */
export type McpTransportFactory = (name: string, config: McpServerConfig, credential?: McpCredential) => MCPTransport;

export interface ServerFromConfigOptions {
  readonly oauthService?: McpOAuthService;
  readonly cacheToolsList?: boolean;
  readonly transport?: MCPTransport;
  /** A provider's answer for this connect. Takes the place of the OAuth service. */
  readonly credential?: McpCredential;
  /** The workspace directories the server is told about (MCP `roots`). See {@link McpServersCapabilityOptions.roots}. */
  readonly roots?: readonly string[];
}

/**
 * Apply the config schema to one server entry.
 *
 * The type says `McpServerConfig`, but hosts pass JSON from their own settings straight through
 * (`{ command, args }`, `{ type: "http", url }`), so `transport` cannot be assumed to be set here.
 * Parsing an already-parsed config changes nothing. An invalid entry comes back with `error` and
 * a placeholder config, so it can fail alone instead of taking its siblings down.
 */
function normalizeServerConfig(name: string, raw: unknown): { readonly config: McpServerConfig; readonly error?: string } {
  const parsed = McpServerConfigSchema.safeParse(raw);
  if (parsed.success) return { config: parsed.data };
  const issues = parsed.error.issues.map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message));
  const entry = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  return {
    config: {
      transport: entry["command"] === undefined && entry["url"] !== undefined ? "http" : "stdio",
      ...(entry["enabled"] === false ? { enabled: false } : {}),
    },
    error: `MCP server "${name}" has an invalid configuration: ${issues.join("; ")}`,
  };
}

export function serverFromConfig(name: string, rawConfig: McpServerConfig, opts: ServerFromConfigOptions = {}): TransportMCPServer {
  const { config, error } = normalizeServerConfig(name, rawConfig);
  if (error !== undefined) throw new Error(error);
  return configuredServer(name, config, opts);
}

function configuredServer(name: string, config: McpServerConfig, opts: ServerFromConfigOptions, request?: FetchLike): TransportMCPServer {
  const transport = opts.transport ?? transportFromConfig(name, config, opts, request);
  const filter = staticFilterFromConfig(config);
  return new TransportMCPServer({
    name,
    transport,
    autoBackgroundMs: config.autoBackgroundMs,
    fingerprint: createHash("sha256").update(JSON.stringify([name, config.transport, config.url,
      config.command, config.args, config.cwd ?? opts.roots?.[0], config.oauth?.clientId, config.headers,
      config.env, config.bearerTokenEnvVar, config.scopes, opts.credential?.principal])).digest("hex"),
    cacheToolsList: opts.cacheToolsList ?? DEFAULT_CACHE_TOOLS,
    ...(filter !== undefined ? { toolFilter: filter } : {}),
    ...(config.startupTimeoutMs !== undefined ? { startupTimeoutMs: config.startupTimeoutMs } : {}),
  });
}

function staticFilterFromConfig(config: McpServerConfig): MCPToolFilterStatic | undefined {
  const allowed = config.allowedTools;
  const blocked = config.blockedTools;
  if (allowed === undefined && blocked === undefined) return undefined;
  return {
    ...(allowed !== undefined ? { allowedToolNames: allowed } : {}),
    ...(blocked !== undefined ? { blockedToolNames: blocked } : {}),
  };
}

function transportFromConfig(
  name: string,
  config: McpServerConfig,
  { oauthService, credential, roots }: ServerFromConfigOptions,
  request?: FetchLike,
): MCPTransport {
  if (config.transport === "stdio") {
    if (config.command === undefined) throw new Error(`MCP server "${name}": stdio transport requires "command".`);
    // A server with no cwd of its own runs in the workspace: it resolves a relative path the
    // model hands it against its process cwd, and the host's cwd (`/` for an app launched from
    // the Finder) is no place to write `test-results/shot.png` to.
    const cwd = config.cwd ?? roots?.[0];
    return mcpStdioTransport({
      protocol: config.protocol,
      name,
      command: config.command,
      ...(config.args !== undefined ? { args: config.args } : {}),
      ...(config.env !== undefined ? { env: config.env } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(config.toolTimeoutMs !== undefined ? { toolTimeoutMs: config.toolTimeoutMs } : {}),
      ...(roots !== undefined ? { roots } : {}),
    });
  }
  if (config.url === undefined) throw new Error(`MCP server "${name}": http transport requires "url".`);
  const oauthProvider = credential === undefined ? resolveOAuthProvider(name, config, oauthService) : undefined;
  const headers = config.headers ?? (request ? undefined : credential?.headers);
  return httpTransport({
    protocol: config.protocol,
    name,
    url: config.url,
    ...(headers !== undefined ? { headers } : {}),
    ...(config.bearerTokenEnvVar !== undefined ? { bearerTokenEnvVar: config.bearerTokenEnvVar } : {}),
    ...(config.toolTimeoutMs !== undefined ? { toolTimeoutMs: config.toolTimeoutMs } : {}),
    ...(oauthProvider !== undefined ? { oauthProvider } : {}),
    ...(roots !== undefined ? { roots } : {}),
  }, request);
}

function resolveOAuthProvider(name: string, config: McpServerConfig, oauthService?: McpOAuthService): OAuthClientProvider | undefined {
  if (oauthService === undefined) return undefined;
  if (config.transport !== "http") return undefined;
  if (config.bearerTokenEnvVar !== undefined) return undefined;
  if (config.headers !== undefined) return undefined;
  if (config.url === undefined) return undefined;
  if (!oauthService.hasTokens(name, config.url)) return undefined;
  return oauthService.getProvider(name, config.url, mcpOAuthSettings(config));
}

/** The OAuth client/scopes a server config pins (Codex `.mcp.json` `oauth` / `scopes`). */
export function mcpOAuthSettings(config: McpServerConfig): McpOAuthClientSettings {
  return {
    ...(config.oauth !== undefined ? { client: config.oauth } : {}),
    ...(config.scopes !== undefined ? { scopes: config.scopes } : {}),
  };
}

function isUnauthorizedLikeError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "UnauthorizedError") return true;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "number" && code === 401) return true;
  if (typeof code === "string" && code === "401") return true;
  return /\b401\b/.test(error.message) || /unauthorized/i.test(error.message);
}

/** Waits for `work`, or rejects as soon as `signal` aborts. */
async function untilAborted(work: Promise<void> | undefined, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  let stop = (): void => {};
  try {
    await Promise.race([work, new Promise<never>((_, reject) => {
      stop = () => reject(signal.reason);
      signal.addEventListener("abort", stop, { once: true });
    })]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** One set of headers per connection. The SDK supplies a replayable JSON string for POSTs. */
function credentialFetch(provider: McpCredentialProvider, request: McpCredentialRequest, initial: McpCredential): FetchLike {
  const { principal } = initial;
  let current = new Headers(initial.headers);
  let refreshing: Promise<void> | undefined;
  const pending = new Map<number, AbortController>();
  async function refresh(): Promise<void> {
    await provider.invalidate?.(request);
    const next = await provider.credentialsFor(request);
    if (!next || next.principal !== principal) throw new Error(`No replacement credential for the same MCP principal on "${request.serverName}".`);
    current = new Headers(next.headers);
  }
  return async (url, init) => {
    const send = () => {
      const headers = new Headers(init?.headers);
      current.forEach((value, key) => headers.set(key, value));
      return fetch(url, { ...init, headers });
    };
    // Legacy MCP sends a cancellation notification instead of aborting the POST.
    const message = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    if (message?.method === "notifications/cancelled") pending.get(message.params.requestId)?.abort();
    const stop = message?.method && message.id !== undefined ? new AbortController() : undefined;
    if (stop) pending.set(message.id, stop);
    try {
      const sent = current;
      const response = await send();
      if (response.status !== 401) return response;
      await response.body?.cancel().catch(() => {});
      const signal = stop && init?.signal ? AbortSignal.any([stop.signal, init.signal]) : stop?.signal ?? init?.signal;
      signal?.throwIfAborted();
      // A late 401 may belong to headers another request already replaced.
      if (sent === current) {
        refreshing ??= refresh().finally(() => { refreshing = undefined; });
        if (signal) await untilAborted(refreshing, signal);
        else await refreshing;
      }
      signal?.throwIfAborted();
      return send();
    } finally {
      if (stop) pending.delete(message.id);
    }
  };
}

interface ControllerOptions {
  readonly name: string;
  readonly config: McpServerConfig;
  /** Why `config` is unusable. The server then reports `failed` without attempting a connection. */
  readonly configError?: string;
  readonly oauthService?: McpOAuthService;
  readonly credentials?: McpCredentialProvider;
  readonly cacheToolsList: boolean;
  readonly transportFactory?: McpTransportFactory;
  readonly roots?: readonly string[];
  readonly onStatusChange?: McpStatusListener;
  readonly reconnectPolicy?: ReconnectPolicy;
  readonly keepAlivePolicy?: KeepAlivePolicy;
  readonly timer: McpTimer;
}

class McpServerController {
  readonly name: string;
  private readonly config: McpServerConfig;
  private readonly configError: string | undefined;
  private readonly oauthService: McpOAuthService | undefined;
  private readonly credentials: McpCredentialProvider | undefined;
  private readonly cacheToolsList: boolean;
  private readonly transportFactory: McpTransportFactory | undefined;
  private readonly roots: readonly string[] | undefined;
  private readonly onStatusChange: McpStatusListener | undefined;
  private readonly reconnectPolicy: ReconnectPolicy | undefined;
  private readonly keepAlivePolicy: KeepAlivePolicy | undefined;
  private readonly timer: McpTimer;
  private server: TransportMCPServer | undefined;
  private authTool: Tool | undefined;
  private session: { readonly events: EventSink | undefined; readonly sessionId: string } | undefined;
  private _status: McpServerStatus = "pending";
  private _error: string | undefined;
  private reconnectAttempts = 0;
  private connectedAt = 0;
  private reconnectHandle: unknown;
  private reconnecting: Promise<void> | undefined;
  /** Counts manual reconnects. A scheduled attempt that one overtook must not schedule another. */
  private manualReconnects = 0;
  /** The last warning since the server was up. Retries that fail the same way do not repeat it. */
  private lastWarning: string | undefined;
  private keepAliveHandle: unknown;
  private disposed = false;

  constructor(opts: ControllerOptions) {
    this.name = opts.name;
    this.config = opts.config;
    this.configError = opts.configError;
    this.oauthService = opts.oauthService;
    this.credentials = opts.credentials;
    this.cacheToolsList = opts.cacheToolsList;
    this.transportFactory = opts.transportFactory;
    this.roots = opts.roots;
    this.onStatusChange = opts.onStatusChange;
    this.reconnectPolicy = opts.reconnectPolicy;
    this.keepAlivePolicy = opts.keepAlivePolicy;
    this.timer = opts.timer;
  }

  view(): McpServerView {
    const client = this.current()?.clientView;
    return {
      ...(client && { protocolVersion: client.protocolVersion, extensions: Object.keys(client.capabilities.extensions ?? {}) }),
      name: this.name,
      transport: this.config.transport,
      status: this._status,
      ...(this._error !== undefined ? { error: this._error } : {}),
    };
  }

  private setStatus(status: McpServerStatus, error?: string): void {
    if (status === this._status && error === this._error) return;
    this._status = status;
    this._error = error;
    this.onStatusChange?.(this.view());
  }

  async connect(ctx: McpConnectContext): Promise<void> {
    if (this.disposed) return;
    this.session = { events: ctx.events, sessionId: ctx.sessionId };
    if (this.config.enabled === false) {
      this.setStatus("disabled");
      return;
    }
    await this.attempt();
  }

  /** The provider's request for this server, when the provider is the one to ask: an http
   *  server whose config carries no credential of its own. */
  private credentialRequest(): McpCredentialRequest | undefined {
    if (this.credentials === undefined) return undefined;
    if (this.config.transport !== "http" || this.config.url === undefined) return undefined;
    if (this.config.headers !== undefined || this.config.bearerTokenEnvVar !== undefined) return undefined;
    return { serverName: this.name, url: this.config.url, sessionId: this.session?.sessionId ?? "" };
  }

  private async attempt(): Promise<McpServerStatus> {
    if (this.configError !== undefined) {
      this.setStatus("failed", this.configError);
      this.emitWarning(this.configError);
      return this._status;
    }
    // Attempts can overlap: a manual reconnect() can fire while an in-flight attempt is still
    // awaiting connect(). Every mutation of the shared `this.server` slot is therefore guarded
    // by identity — an attempt only ever publishes/retracts the server IT created, never a
    // sibling's. Without this, a losing attempt's cleanup would tear down the winner's live
    // connection (and a stale connect() success would leak an orphaned server/child process).
    let server: TransportMCPServer | undefined;
    const request = this.credentialRequest();
    try {
      const credential = request && await this.credentials!.credentialsFor(request);
      if (this.disposed) return this._status;
      server = configuredServer(this.name, this.config, {
        ...(this.oauthService !== undefined ? { oauthService: this.oauthService } : {}),
        cacheToolsList: this.cacheToolsList,
        ...(credential !== undefined ? { credential } : {}),
        ...(this.roots !== undefined ? { roots: this.roots } : {}),
        ...(this.transportFactory !== undefined ? { transport: this.transportFactory(this.name, this.config, credential) } : {}),
      }, request && credential && !this.transportFactory ? credentialFetch(this.credentials!, request, credential) : undefined);
      const mine = server;
      this.server = mine;
      // Guard the drop callback by identity (mirrors runKeepAlivePing): a stale close from
      // THIS server must not null out a newer server that has since replaced it.
      mine.onUnexpectedClose?.((reason) => {
        if (this.server === mine) this.onDrop(reason);
      });
      await mine.connect();
      if (this.server !== mine) {
        // A newer attempt superseded us mid-connect — don't leak this now-orphaned connection.
        await mine.close().catch(() => undefined);
        return this._status;
      }
      this.connectedAt = Date.now();
      this.lastWarning = undefined;
      this.setStatus("connected");
      if (mine.clientView?.protocolVersion !== "2026-07-28") this.scheduleKeepAlive();
    } catch (error) {
      // React only if we're still the current attempt; a superseding attempt owns the state.
      const current = !this.disposed && (this.server === server || this.server === undefined);
      if (current) {
        this.cancelKeepAlive();
        if (this.shouldMarkNeedsAuth(error)) {
          this.setStatus("needs-auth", `${this.name} requires OAuth — call the "${qualifyMcpToolName(this.name, "authenticate")}" tool`);
        } else {
          const tail = server?.stderrSnapshot?.().trimEnd();
          const base = error instanceof Error ? error.message : String(error);
          this.setStatus("failed", tail ? `${base}\nstderr: ${tail}` : base);
          this.emitWarning(`MCP server "${this.name}" failed to connect: ${this._error}`);
        }
      }
      // Close the server WE created (not this.server, which may be a newer winner), and only
      // release the shared slot when it still points at ours.
      await server?.close().catch(() => undefined);
      if (this.server === server) this.server = undefined;
    }
    return this._status;
  }

  async reconnect(): Promise<void> {
    if (this.disposed) throw new Error(`MCP server "${this.name}" has been shut down.`);
    this.cancelScheduledReconnect();
    this.cancelKeepAlive();
    this.reconnectAttempts = 0;
    this.manualReconnects += 1;
    this.lastWarning = undefined;
    await this.server?.close().catch(() => undefined);
    this.server = undefined;
    this.setStatus("pending");
    const status = await this.attempt();
    if (status !== "connected") {
      throw new Error(this._error ?? `MCP server "${this.name}" failed to reconnect.`);
    }
  }

  async close(): Promise<void> {
    this.cancelScheduledReconnect();
    this.cancelKeepAlive();
    await this.server?.close().catch(() => undefined);
    this.server = undefined;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.close();
  }

  /**
   * What this server offers, for a host that wants to SHOW it rather than call it.
   *
   * Separate from `toolProvider().listTools`, which exists to hand the model runnable
   * tools: that one substitutes an auth tool while a server is stuck on OAuth, and it
   * namespaces every name. This returns the server's own list, unwrapped, and an empty
   * one whenever the server is not connected — a disconnected server has no tools to
   * describe, and asking is not worth an exception.
   */
  current(): MCPServer | undefined { return this._status === "connected" ? this.server : undefined; }

  async listTools(): Promise<readonly MCPTool[]> {
    if (this._status !== "connected" || this.server === undefined) return [];
    return await this.server.listTools().catch(() => []);
  }

  toolProvider(options: McpToolCallOptions = {}): ToolProvider {
    let bound: MCPServer | undefined;
    let provider: ToolProvider | undefined;
    return {
      id: mcpProviderId(this.name),
      listTools: async (ctx: RunContext): Promise<readonly Tool[]> => {
        if (this._status === "needs-auth") return [this.authToolInstance()];
        if (this._status !== "connected" || this.server === undefined) return [];
        if (bound !== this.server || !provider) {
          bound = this.server;
          const lost = this.server;
          provider = mcpToolProvider(lost, { ...options, renew: (signal, now) => this.renew(lost, signal, now) });
        }
        return provider.listTools(ctx);
      },
      whyMissing: (name) => {
        // Switched off, or shut down with its owner: nothing to wait for.
        if (this.disposed || this.config.enabled === false) return undefined;
        if (!isMcpToolOf(this.name, name) || hiddenByFilter(this.name, staticFilterFromConfig(this.config), name)) return undefined;
        const server = `MCP server "${this.name}"`;
        switch (this._status) {
          case "connected":
            return this.server && mcpToolProvider(this.server, options).whyMissing?.(name);
          case "pending":
            return `${server} is still connecting, so "${name}" cannot be called yet. Try again shortly.`;
          case "needs-auth":
            return `${server} needs the user to authorize it again before "${name}" can be called. Use "${qualifyMcpToolName(this.name, "authenticate")}".`;
          case "failed":
            return `${server} is not connected, so "${name}" cannot be called now.${this._error !== undefined ? ` ${this._error}` : ""}`;
          default:
            return undefined;
        }
      },
    };
  }

  private shouldMarkNeedsAuth(error: unknown): boolean {
    if (this.oauthService === undefined) return false;
    if (this.config.transport !== "http") return false;
    if (this.config.bearerTokenEnvVar !== undefined) return false;
    if (this.config.headers !== undefined) return false;
    return isUnauthorizedLikeError(error);
  }

  private authToolInstance(): Tool {
    if (this.authTool === undefined) {
      if (this.oauthService === undefined || this.config.url === undefined) {
        throw new Error(`MCP server "${this.name}" is in needs-auth without an OAuth service / url.`);
      }
      this.authTool = createMcpAuthTool({
        serverName: this.name,
        serverUrl: this.config.url,
        oauthService: this.oauthService,
        oauthSettings: mcpOAuthSettings(this.config),
        reconnect: () => this.reconnect(),
      });
    }
    return this.authTool;
  }

  private onDrop(reason: { error?: Error; stderr?: string }): void {
    this.cancelKeepAlive();
    const parts = [`MCP server "${this.name}" closed unexpectedly`];
    if (reason.error !== undefined) parts.push(reason.error.message);
    if (reason.stderr !== undefined && reason.stderr.length > 0) parts.push(`stderr: ${reason.stderr.trimEnd()}`);
    this.setStatus("failed", parts.join("\n"));
    this.emitWarning(this._error);
    void this.server?.close().catch(() => undefined);
    this.server = undefined;
    this.retryDropped();
  }

  private scheduleKeepAlive(): void {
    this.cancelKeepAlive();
    const policy = this.keepAlivePolicy;
    if (policy === undefined || this.disposed) return;
    if (this.server === undefined || this._status !== "connected") return;
    this.keepAliveHandle = this.timer.setTimeout(() => {
      this.keepAliveHandle = undefined;
      void this.runKeepAlivePing();
    }, policy.intervalMs);
  }

  private async runKeepAlivePing(): Promise<void> {
    const server = this.server;
    const policy = this.keepAlivePolicy;
    if (this.disposed || policy === undefined || server === undefined || this._status !== "connected") return;

    try {
      await server.ping({ timeoutMs: policy.timeoutMs });
    } catch (error) {
      if (this.disposed || this.server !== server) return;
      const base = error instanceof Error ? error.message : String(error);
      const message = `MCP server "${this.name}" keep-alive ping failed: ${base}`;
      this.setStatus("failed", message);
      this.emitWarning(message);
      await server.close().catch(() => undefined);
      if (this.server === server) this.server = undefined;
      this.retryDropped();
      return;
    }

    if (!this.disposed && this.server === server && this._status === "connected") this.scheduleKeepAlive();
  }

  private cancelKeepAlive(): void {
    if (this.keepAliveHandle !== undefined) {
      this.timer.clearTimeout(this.keepAliveHandle);
      this.keepAliveHandle = undefined;
    }
  }

  /** A connection that held starts the count over. One that drops right after each connect uses it
   *  up, or it would be retried forever. */
  private retryDropped(): void {
    if (this.reconnectPolicy !== undefined && Date.now() - this.connectedAt >= this.reconnectPolicy.maxDelayMs) this.reconnectAttempts = 0;
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    const policy = this.reconnectPolicy;
    if (policy === undefined || this.disposed) return;
    if (this.reconnectAttempts >= policy.maxRetries) {
      this.emitWarning(`MCP server "${this.name}" gave up reconnecting after ${policy.maxRetries} attempts.`);
      return;
    }
    const delay = Math.min(policy.maxDelayMs, policy.initialDelayMs * policy.factor ** this.reconnectAttempts);
    this.reconnectAttempts += 1;
    this.cancelScheduledReconnect();
    this.reconnectHandle = this.timer.setTimeout(() => {
      this.reconnectHandle = undefined;
      this.reconnecting = this.runScheduledReconnect();
    }, delay);
  }

  /** The connection after `lost`, once a reconnect under way is done. A call that found its session gone
   *  knows the server is there, and passes `now` to not wait for a scheduled one. Undefined when the
   *  server is not back, or no reconnect was scheduled because the policy is off or used up. */
  private async renew(lost: MCPServer, signal: AbortSignal, now: boolean): Promise<MCPServer | undefined> {
    if (now && this.reconnectHandle !== undefined) {
      this.cancelScheduledReconnect();
      this.reconnecting = this.runScheduledReconnect();
    }
    await untilAborted(this.reconnecting, signal);
    const server = this.current();
    return server === lost ? undefined : server;
  }

  private async runScheduledReconnect(): Promise<void> {
    if (this.disposed) return;
    const { manualReconnects } = this;
    this.setStatus("pending");
    const status = await this.attempt();
    // On failure, back off again. Retrying does not help a server that waits for the user to
    // authorize it.
    if (status === "failed" && manualReconnects === this.manualReconnects) this.scheduleReconnect();
  }

  private cancelScheduledReconnect(): void {
    if (this.reconnectHandle !== undefined) {
      this.timer.clearTimeout(this.reconnectHandle);
      this.reconnectHandle = undefined;
    }
  }

  private emitWarning(message: string | undefined): void {
    if (message === undefined || message === this.lastWarning) return;
    this.lastWarning = message;
    this.session?.events?.emit({ type: "warning", address: "main", sessionId: this.session.sessionId, message });
  }
}

export interface McpServersCapabilityOptions extends McpToolCallOptions {
  readonly sessionOptions?: McpRuntimeOptions;
  readonly ownerKey?: string;
  readonly oauthService?: McpOAuthService;
  /** Credentials the host hands out per connect. See {@link McpCredentialProvider}. */
  readonly credentials?: McpCredentialProvider;
  /**
   * Transports this host is willing to run. Omitted means both — the local default, and what
   * every existing caller gets. A server host passes `["http"]`; see
   * {@link McpTransportNotPermittedError} for why that is the host's call rather than core's.
   */
  readonly allowedTransports?: readonly McpTransportKind[];
  readonly cacheToolsList?: boolean;
  readonly transportFactory?: McpTransportFactory;
  /**
   * The workspace these servers serve, as absolute directories. Each server is told about them
   * through MCP `roots` (the client declares the capability and answers `roots/list`), and an
   * stdio server with no `cwd` of its own is started in the first one. Omitted: no `roots`
   * capability, and an stdio server inherits the host's cwd — right for a process-wide set that
   * serves every directory, wrong for one bound to a workspace.
   */
  readonly roots?: readonly string[];
  /**
   * How to bring back a server that drops after it was connected. Omitted: an http server is
   * retried by {@link DEFAULT_RECONNECT_POLICY}, and an stdio server, whose process died, stays down
   * until `reconnect()`. A policy applies to both, `false` turns retrying off. A first connect that
   * fails is not retried.
   */
  readonly reconnectPolicy?: ReconnectPolicy | false;
  readonly keepAlive?: KeepAlivePolicy;
  readonly timer?: McpTimer;
  /**
   * A set of servers this session VIEWS but does not own — the host's process-shared set, passed
   * in rather than looked up, so who shares with whom is a composition decision made in one
   * place. Omit it and the session sees only what it owns.
   */
  readonly sharedServers?: McpServersHandle;
}

/**
 * What `connect` binds the controllers to: the sink that receives status warnings and the
 * session id stamped on them. Both are what the caller ALREADY resolved — a harness-level
 * connect has no session and no sink of its own, and passes neither, so its warnings surface
 * through `onStatusChange` instead.
 */
export interface McpConnectContext {
  readonly sessionId: string;
  readonly events?: EventSink | undefined;
}

export interface McpServersHandle {
  /** Borrow the current connection. Never retain it across a reconnect. */
  current?(name: string): MCPServer | undefined;
  list(): readonly McpServerView[];
  /** Tools a connected server exposes. Empty for an unknown or disconnected server. */
  listTools(name: string): Promise<readonly MCPTool[]>;
  reconnect(name: string): Promise<void>;
  onStatusChange(listener: McpStatusListener): () => void;
  /**
   * One runnable-tool provider per server (what a session hands the model). `options` are the
   * viewing session's: a shared connection calls with whatever `callMeta` the caller passes.
   */
  toolProviders(options?: McpToolCallOptions): readonly ToolProvider[];
  /** Connect every server in parallel, fault-isolated (a failure is a status, never a throw). */
  connect(ctx: McpConnectContext): Promise<void>;
  shutdown(): Promise<void>;
}

function reconnectOptions(
  config: McpServerConfig,
  policy: ReconnectPolicy | false | undefined,
): { reconnectPolicy?: ReconnectPolicy } {
  const applied = policy ?? (config.transport === "http" ? DEFAULT_RECONNECT_POLICY : false);
  return applied === false ? {} : { reconnectPolicy: applied };
}

function keepAliveOptions(
  config: McpServerConfig,
  defaults: KeepAlivePolicy | undefined,
): { keepAlivePolicy?: KeepAlivePolicy } {
  const intervalMs = config.keepAliveIntervalMs ?? defaults?.intervalMs;
  if (intervalMs === undefined) return {};
  const timeoutMs = config.keepAliveTimeoutMs ?? defaults?.timeoutMs;
  return { keepAlivePolicy: timeoutMs === undefined ? { intervalMs } : { intervalMs, timeoutMs } };
}

/**
 * Refuse, up front, any server this host does not offer a transport for.
 *
 * A server switched off in configuration is none of this rule's business: `enabled: false` is
 * how one configuration file serves both a laptop and a server, and rejecting it would take
 * that away for no gain — a disabled server spawns nothing.
 */
export function assertMcpTransportsPermitted(
  configs: Record<string, McpServerConfig>,
  allowed: readonly McpTransportKind[] | undefined,
): void {
  if (allowed === undefined) return;
  for (const [name, raw] of Object.entries(configs)) {
    const { config, error } = normalizeServerConfig(name, raw);
    // An invalid entry never starts, and its transport is only a guess: it fails on its own.
    if (error !== undefined || config.enabled === false) continue;
    if (!allowed.includes(config.transport)) {
      throw new McpTransportNotPermittedError(name, config.transport, allowed);
    }
  }
}

/**
 * The controller set behind a group of configured servers — buildable on its own so a HARNESS
 * can hold one set of connections for every session it serves (`HarnessInfrastructure.mcpServers`), or a session can
 * own a private set (`mcpServersCapability`). Nothing connects until `handle.connect()`.
 *
 * Transport admission is checked HERE, while the set is being built, and not where the
 * transport is actually constructed. That is deliberate: `transportFromConfig` runs inside
 * `attempt()`, whose whole job is to be fault-isolated — it turns a throw into a `failed`
 * status and a warning, which is right for "the server is down" and wrong for "this host will
 * not run that". A misconfiguration should be a startup error the deployer cannot miss, not one
 * more warning in a stream, so it is raised before a single controller exists.
 */
export function createMcpServers(
  configs: Record<string, McpServerConfig>,
  options: McpServersCapabilityOptions = {},
): McpServersHandle {
  assertMcpTransportsPermitted(configs, options.allowedTransports);
  const listeners = new Set<McpStatusListener>();
  const notify: McpStatusListener = (view) => {
    for (const listener of listeners) listener(view);
  };

  const controllers = Object.entries(configs).map(([name, raw]) => {
    const { config, error } = normalizeServerConfig(name, raw);
    return new McpServerController({
      name,
      config,
      ...(error !== undefined ? { configError: error } : {}),
      ...(options.oauthService !== undefined ? { oauthService: options.oauthService } : {}),
      ...(options.credentials !== undefined ? { credentials: options.credentials } : {}),
      cacheToolsList: options.cacheToolsList ?? DEFAULT_CACHE_TOOLS,
      ...(options.transportFactory !== undefined ? { transportFactory: options.transportFactory } : {}),
      ...(options.roots !== undefined ? { roots: options.roots } : {}),
      ...reconnectOptions(config, options.reconnectPolicy),
      ...keepAliveOptions(config, options.keepAlive),
      onStatusChange: notify,
      timer: options.timer ?? REAL_TIMER,
    });
  });
  const byName = new Map(controllers.map((c) => [c.name, c]));
  let shuttingDown: Promise<void> | undefined;

  const shutdown = async (): Promise<void> => {
    if (shuttingDown !== undefined) return shuttingDown;
    shuttingDown = (async () => {
      for (const c of [...controllers].reverse()) await c.dispose();
      listeners.clear();
    })();
    return shuttingDown;
  };

  const providers = controllers.map((c) => c.toolProvider());
  const views = new WeakMap<McpToolCallOptions, ToolProvider[]>();
  const handle: McpServersHandle = {
    current: name => byName.get(name)?.current(),
    list: () => controllers.map((c) => c.view()),
    listTools: async (name) => (await byName.get(name)?.listTools()) ?? [],
    reconnect: async (name) => {
      const controller = byName.get(name);
      if (controller === undefined) throw new Error(`Unknown MCP server: ${name}`);
      await controller.reconnect();
    },
    onStatusChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    toolProviders: callOptions => {
      if (!callOptions) return providers;
      let view = views.get(callOptions);
      if (!view) {
        view = controllers.map(c => c.toolProvider(callOptions));
        views.set(callOptions, view);
      }
      return view;
    },
    connect: async (ctx) => {
      await Promise.all(controllers.map((c) => c.connect(ctx)));
    },
    shutdown,
  };
  return handle;
}

/** A configuration's identity, whatever order its keys were written in: servers with the same name
 *  and the same fingerprint are the same server, and may share one connection. */
export function mcpConfigFingerprint(config: McpServerConfig): string {
  return JSON.stringify(config, (_key, value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value,
  );
}

/**
 * One view over servers that live in different sets: each name is served by the set it maps to,
 * and a server no name maps to is not there. The view connects and shuts down nothing — the sets
 * belong to whoever built them. It reads `servedBy` on every call, so an owner may fill it later.
 */
export function composeMcpServers(servedBy: ReadonlyMap<string, McpServersHandle>): McpServersHandle {
  return {
    current: (name) => servedBy.get(name)?.current?.(name),
    list: () => [...servedBy].flatMap(([name, set]) => set.list().filter((view) => view.name === name)),
    listTools: async (name) => (await servedBy.get(name)?.listTools(name)) ?? [],
    reconnect: async (name) => {
      const set = servedBy.get(name);
      if (set === undefined) throw new Error(`Unknown MCP server: ${name}`);
      await set.reconnect(name);
    },
    onStatusChange: (listener) => {
      const unsubscribe = [...new Set(servedBy.values())].map((set) => set.onStatusChange((view) => {
        if (servedBy.get(view.name) === set) listener(view);
      }));
      return () => { for (const off of unsubscribe) off(); };
    },
    toolProviders: (options) => [...servedBy].flatMap(([name, set]) =>
      set.toolProviders(options).filter((provider) => provider.id === mcpProviderId(name))),
    connect: async () => {},
    shutdown: async () => {},
  };
}

/**
 * The session-tier MCP capability. It covers both topologies, deciding between them from what the
 * host handed it rather than from which function the caller picked:
 *
 *  - The host passed shared servers (`options.sharedServers`)? This is a VIEW over them. It
 *    connects nothing and shuts nothing down — the harness owns those connections; this
 *    capability only hands the model their tools, publishes them as its `mcp` service (so `session.mcp?.list() ?? []` and friends work) and mirrors status changes into this
 *    session's event stream as warnings.
 *  - It didn't? Then `configs` is all this session sees, and those controllers are built,
 *    connected and shut down with the session, owned by it outright.
 *
 * Both at once is the interesting case: `configs` (a server only this session connects — a
 * REPL kernel keyed by conversation id, say) is then an OVERLAY on the shared set. A name in
 * `configs` SHADOWS the shared server of the same name for this session — the two would
 * otherwise produce identical `mcp__<name>__<tool>` tool names. Shadowing is a view-level
 * decision: the shared connection itself keeps running for every other session.
 *
 * Either way only what this session OWNS is connected and shut down here.
 */
export function mcpServersCapability(
  configs: Record<string, McpServerConfig> = {},
  options: McpServersCapabilityOptions = {},
): Capability {
  /** The host's set, if it gave this session one. Undefined = this session views only its own. */
  let shared: McpServersHandle | undefined = options.sharedServers;
  const ownNames = new Set(Object.keys(configs));
  const ownProviderIds = new Set([...ownNames].map(mcpProviderId));
  let runtime: McpSessionRuntime | undefined;
  const callOptions: McpToolCallOptions = { callMeta: options.callMeta, runtime: () => runtime };
  const own = ownNames.size > 0 ? createMcpServers(configs, options) : undefined;
  let unsubscribe: (() => void) | undefined;

  const providers: ToolProvider[] = [
    ...(own?.toolProviders(callOptions) ?? []),
    {
      id: "mcp:shared",
      listTools: async (ctx: RunContext): Promise<readonly Tool[]> => {
        // The set bound at provision time, not a fresh lookup: which servers this session views
        // was decided once, by its configuration, and must not drift mid-run.
        if (shared === undefined) return [];
        const tools: Tool[] = [];
        for (const provider of shared.toolProviders(callOptions)) {
          // Skip a shared server this session overlays: same name, same qualified tool names.
          if (ownProviderIds.has(provider.id)) continue;
          tools.push(...(await provider.listTools(ctx)));
        }
        return tools;
      },
      whyMissing: async (name) => {
        for (const provider of shared?.toolProviders(callOptions) ?? []) {
          if (ownProviderIds.has(provider.id)) continue;
          const reason = await provider.whyMissing?.(name);
          if (reason !== undefined) return reason;
        }
        return undefined;
      },
    },
    ...(options.sessionOptions?.approveSubscription ? [{ id: "mcp-events", listTools: async () => runtime ? subscriptionTools(runtime) : [] }] : []),
  ];

  /**
   * What `openSession` does: bind the shared set for this
   * session's view, connect what this session OWNS, and subscribe for the rest.
   */
  const open = async (ctx: SessionContext): Promise<void> => {
    const events = ctx.events;
    // Nothing shared and nothing of its own means this capability should never have been
    // assembled — diagnose rather than hand back an empty handle.
    if (shared === undefined && own === undefined) {
      throw new Error("mcpServersCapability was given no servers of its own and no shared set to view.");
    }
    // Session-owned controllers emit their own warnings once connected (they hold the
    // session); the shared ones have no session, so this session subscribes for them.
    if (own !== undefined) await own.connect({ sessionId: ctx.sessionId, events });
    if (shared !== undefined) {
      const warned = new Map<string, string>();
      const warn = (view: McpServerView): void => {
        if (ownNames.has(view.name)) return;
        if (view.status === "connected") warned.delete(view.name);
        // Retries that fail the same way are one warning.
        if (view.status !== "failed" || view.error === undefined || warned.get(view.name) === view.error) return;
        warned.set(view.name, view.error);
        events?.emit({ type: "warning", address: "main", sessionId: ctx.sessionId, message: `MCP server "${view.name}" failed: ${view.error}` });
      };
      // Servers that failed before this session existed: tell it once at open.
      for (const view of shared.list()) warn(view);
      unsubscribe = shared.onStatusChange(warn);
    }
    // This session's own servers first, the shared set for what they don't name.
    const servedBy = new Map<string, McpServersHandle>();
    if (own !== undefined) for (const name of ownNames) servedBy.set(name, own);
    if (shared !== undefined) for (const { name } of shared.list()) if (!servedBy.has(name)) servedBy.set(name, shared);
    const view = { ...composeMcpServers(servedBy), toolProviders: () => providers };
    runtime = new McpSessionRuntime(ctx, view, options.sessionOptions, options.ownerKey);
    // Retain the capability-level controller API for hosts. A borrowed view can
    // release its own listeners and overlay only, never the pool it is viewing.
    handle = { ...view, ...runtime.service, shutdown: dispose };
    await runtime.open();
  };

  /** The merged view handed out as the session's service; bound by `open`. */
  let handle: (McpServersHandle & McpSessionRuntime["service"]) | undefined;

  const dispose = async (): Promise<void> => {
    await runtime?.close();
    unsubscribe?.();
    unsubscribe = undefined;
    shared = undefined;
    await own?.shutdown();
  };

  return {
    name: "mcp",
    toolProviders: providers,
    /** The merged view (shared ∪ own), bound at open. */
    get service() {
      return handle;
    },
    openSession: open,
    closeSession: dispose,
  };
}
