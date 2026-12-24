import { followTask } from "./follow-task.ts";
import type { Client, FetchLike, Transport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { SdkErrorCode, SdkHttpError, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { OAuthClientProvider } from "@modelcontextprotocol/client";
import { createAgentClient } from "./sdk-client.ts";
import type { McpClient, McpToolPage } from "./client.ts";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  MCPCallToolOptions,
  MCPListResourcesResult,
  MCPPingOptions,
  MCPReadResourceResult,
  MCPTool,
  MCPToolResult,
  MCPTransport,
  UnexpectedCloseListener,
  UnexpectedCloseReason,
} from "./types.ts";

const STDERR_BUFFER_CAPACITY = 4 * 1024;

interface McpRootsResult {
  roots: { uri: string; name?: string }[];
}

/**
 * The client side of MCP `roots`: the directories a server may treat as the workspace. A server
 * that checks paths against roots (chrome-devtools-mcp writing a screenshot, a filesystem server)
 * otherwise falls back to its own default — usually the OS temp directory only — so a client that
 * never declares the capability gets "path is not within any of the configured workspace roots"
 * for every path in the project it is working on.
 */
function rootsResult(roots: readonly string[]): McpRootsResult {
  return { roots: roots.map((dir) => ({ uri: pathToFileURL(dir).href, name: basename(dir) || dir })) };
}

interface SdkTransportConfig {
  readonly name: string;
  readonly makeSdkTransport: () => Transport;
  readonly toolTimeoutMs?: number;
  readonly protocol?: "auto" | "legacy" | "2026-07-28";
  readonly webhook?: { url: string; secretProvider?: () => string };
  readonly captureStderr: boolean;
  readonly isTerminalError?: (error: Error) => boolean;
  /** Absolute directories answered to `roots/list`. Omitted: the client declares no `roots` capability. */
  readonly roots?: readonly string[];
}

/** The server refused a call because it no longer knows the session. The call did not run. */
export class McpSessionLostError extends Error {
  constructor(cause: Error) {
    super(`the connection was lost: ${cause.message}`, { cause });
    this.name = "McpSessionLostError";
  }
}

class SdkMcpTransport implements MCPTransport {
  readonly name: string;
  private readonly cfg: SdkTransportConfig;

  private client: Client | undefined;
  clientView?: McpClient;
  private readonly changes = new Set<() => void>();

  onToolsChanged(listener: () => void): () => void {
    this.changes.add(listener);
    return () => this.changes.delete(listener);
  }
  private readonly stderrBuffer = new BoundedTail(STDERR_BUFFER_CAPACITY);
  private started = false;
  private closed = false;
  // Flips true only after `connect()` resolves AND the caller has not torn down mid-startup;
  // the hooks gate on it so a handshake-phase death rides `connect()` rejecting instead.
  private ready = false;
  private hooksInstalled = false;
  private listener: UnexpectedCloseListener | undefined;
  private lastError: Error | undefined;
  // Buffered when the transport drops before a listener registers; replayed on registration.
  private pending: UnexpectedCloseReason | undefined;
  // Latch so `onerror` + `onclose` for the same failure don't double-fire the listener.
  private fired = false;
  private dropError: Error | undefined;
  private readonly sessionLosses = new WeakSet<Error>();

  constructor(cfg: SdkTransportConfig) {
    this.name = cfg.name;
    this.cfg = cfg;
  }

  async connect(): Promise<void> {
    if (this.closed) throw new Error(`MCP transport "${this.name}" is closed.`);
    if (this.started) return;
    this.started = true;

    const sdkTransport = this.cfg.makeSdkTransport();
    if (this.cfg.captureStderr) this.attachStderr(sdkTransport);

    const { client, connected } = createAgentClient({
      ...this.cfg, roots: this.cfg.roots && rootsResult(this.cfg.roots).roots,
    }, () => { for (const listener of this.changes) listener(); });
    this.client = client;
    // Hooks BEFORE the handshake so an onclose firing between handshake completion and our
    // wiring is never lost; the hooks themselves gate on `ready`.
    this.installHooks(client);
    try {
      await client.connect(sdkTransport);
    } catch (error) {
      await this.closeStarted();
      throw error;
    }
    if (this.closed) {
      await this.closeStarted();
      throw new Error(`MCP transport "${this.name}" was closed during startup.`);
    }
    this.clientView = this.explainDrops(connected());
    this.ready = true;
  }

  /** A drop closes the client, which fails every call in flight with no more than "Connection closed". */
  private explainDrops(view: McpClient): McpClient {
    return { ...view, tools: { ...view.tools, call: async (name, args, options) => {
      try {
        return await view.tools.call(name, args, options);
      } catch (error) {
        if (options?.signal?.aborted) throw error;
        if (error instanceof Error && this.sessionLosses.has(error)) {
          // Before the caller hears of it, so that it finds the reconnect under way.
          this.fireUnexpectedClose({ error });
          throw new McpSessionLostError(error);
        }
        if (this.dropError !== undefined) throw new Error(`the connection was lost: ${this.dropError.message}`, { cause: error });
        throw error;
      }
    } } };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.closeStarted();
  }

  async listToolPage(): Promise<McpToolPage> {
    const result = await this.requireClient().listTools(undefined, { cacheMode: "refresh" });
    return { tools: result.tools, ttlMs: typeof result.ttlMs === "number" ? result.ttlMs : undefined, cacheScope: result.cacheScope === "private" || result.cacheScope === "public" ? result.cacheScope : undefined };
  }

  async listTools(): Promise<readonly MCPTool[]> {
    const res = await this.requireClient().listTools();
    return res.tools;
  }

  async ping(options?: MCPPingOptions): Promise<void> {
    if (this.requireClient().getProtocolEra() === "modern") return;
    await this.requireClient().ping(buildRequestOptions(options?.timeoutMs, options?.signal));
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown> | null,
    options?: MCPCallToolOptions,
  ): Promise<MCPToolResult> {
    const view = this.clientView;
    if (!view) throw new Error("MCP client is disconnected");
    const result = await view.tools.call(toolName, args, options);
    if (result.type === "complete") return result.result;
    if (result.type === "input_required") throw new Error("This MCP call requires an input handler");
    return followTask(() => view, result.task, options?.signal);
  }

  async listResources(params?: { cursor?: string }): Promise<MCPListResourcesResult> {
    return this.requireClient().listResources(params);
  }

  async readResource(uri: string): Promise<MCPReadResourceResult> {
    return this.requireClient().readResource({ uri });
  }

  onUnexpectedClose(listener: UnexpectedCloseListener): void {
    this.listener = listener;
    const pending = this.pending;
    if (pending !== undefined) {
      this.pending = undefined;
      listener(pending);
    }
  }

  stderrSnapshot(): string {
    return this.stderrBuffer.snapshot();
  }

  private requireClient(): Client {
    if (!this.client) throw new Error(`MCP transport "${this.name}" is not connected.`);
    return this.client;
  }

  private async closeStarted(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    const c = this.client;
    this.client = undefined;
    this.clientView = undefined;
    await c?.close();
  }

  private attachStderr(sdkTransport: unknown): void {
    // `stderr:'pipe'` returns a PassThrough immediately (SDK), so this drain is wired before
    // the child spawns. We MUST drain it — an undrained full pipe can block the child.
    const stderr = (sdkTransport as { stderr?: NodeJS.ReadableStream | null }).stderr;
    stderr?.on("data", (chunk: Buffer | string) => {
      this.stderrBuffer.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });
  }

  private installHooks(client: Client): void {
    if (this.hooksInstalled) return;
    this.hooksInstalled = true;
    client.onclose = () => {
      if (this.closed) return; // intentional close
      if (!this.ready) return; // handshake-phase death → connect() rejects
      const stderr = this.stderrBuffer.snapshot();
      this.fireUnexpectedClose({ error: this.lastError, stderr: stderr.length > 0 ? stderr : undefined });
    };
    client.onerror = (error: Error) => {
      // Errors are informational on their own; `onclose` is what says the transport is gone.
      // For http there is no onclose for remote drops, so a terminal error stands in.
      this.lastError = error;
      if (this.closed) return;
      if (!this.ready) return;
      if (isLostHttpSession(client, error)) {
        // Not at once: closing the client would hide from the request that got this answer that it
        // did, and with that, that it never ran.
        this.sessionLosses.add(error);
        setTimeout(() => { if (!this.closed) this.fireUnexpectedClose({ error }); }, 0);
      } else if (this.cfg.isTerminalError?.(error)) this.fireUnexpectedClose({ error });
    };
  }

  private fireUnexpectedClose(reason: UnexpectedCloseReason): void {
    if (this.fired) return;
    this.fired = true;
    this.dropError = reason.error;
    if (this.listener !== undefined) this.listener(reason);
    else this.pending = reason;
  }
}

class BoundedTail {
  private buffer = "";
  private readonly capacity: number;
  constructor(capacity: number) {
    this.capacity = capacity;
  }
  push(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > this.capacity) {
      this.buffer = this.buffer.slice(this.buffer.length - this.capacity);
    }
  }
  snapshot(): string {
    return this.buffer;
  }
}

function buildRequestOptions(
  toolTimeoutMs: number | undefined,
  signal: AbortSignal | undefined,
): { signal?: AbortSignal; timeout?: number } | undefined {
  if (toolTimeoutMs === undefined && signal === undefined) return undefined;
  const out: { signal?: AbortSignal; timeout?: number } = {};
  if (toolTimeoutMs !== undefined) out.timeout = toolTimeoutMs;
  if (signal !== undefined) out.signal = signal;
  return out;
}

export interface MCPStdioConfig {
  readonly name: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Record<string, string>;
  readonly cwd?: string;
  readonly toolTimeoutMs?: number;
  readonly protocol?: "auto" | "legacy" | "2026-07-28";
  readonly webhook?: { url: string; secretProvider?: () => string };
  /** Absolute directories the server may treat as the workspace (MCP `roots`). */
  readonly roots?: readonly string[];
}

export function mcpStdioTransport(config: MCPStdioConfig): MCPTransport {
  return new SdkMcpTransport({
    name: config.name, protocol: config.protocol, webhook: config.webhook,
    captureStderr: true,
    ...(config.roots !== undefined ? { roots: config.roots } : {}),
    ...(config.toolTimeoutMs !== undefined ? { toolTimeoutMs: config.toolTimeoutMs } : {}),
    makeSdkTransport: () =>
      new StdioClientTransport({
        command: config.command,
        ...(config.args !== undefined ? { args: [...config.args] } : {}),
        env: mergeStdioEnv(config.env),
        ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
        stderr: "pipe",
      }),
  });
}

export function mergeStdioEnv(configEnv?: Record<string, string>): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) merged[key] = value;
  }
  if (configEnv !== undefined) Object.assign(merged, configEnv);
  return merged;
}

export interface MCPHttpConfig {
  readonly name: string;
  readonly url: string;
  readonly headers?: Record<string, string>;
  readonly bearerTokenEnvVar?: string;
  readonly toolTimeoutMs?: number;
  readonly protocol?: "auto" | "legacy" | "2026-07-28";
  readonly webhook?: { url: string; secretProvider?: () => string };
  readonly oauthProvider?: OAuthClientProvider;
  readonly envLookup?: (name: string) => string | undefined;
  /** Absolute directories the server may treat as the workspace (MCP `roots`). */
  readonly roots?: readonly string[];
}

export function mcpStreamableHttpTransport(config: MCPHttpConfig): MCPTransport {
  return httpTransport(config);
}

export function httpTransport(config: MCPHttpConfig, request?: FetchLike): MCPTransport {
  const envLookup = config.envLookup ?? ((name) => process.env[name]);
  const headers = buildMcpHttpHeaders(config, envLookup);
  return new SdkMcpTransport({
    name: config.name, protocol: config.protocol, webhook: config.webhook,
    captureStderr: false,
    isTerminalError: isTerminalTransportError,
    ...(config.roots !== undefined ? { roots: config.roots } : {}),
    ...(config.toolTimeoutMs !== undefined ? { toolTimeoutMs: config.toolTimeoutMs } : {}),
    makeSdkTransport: () =>
      new StreamableHTTPClientTransport(new URL(config.url), {
        ...(request && { fetch: request }),
        ...(headers !== undefined ? { requestInit: { headers } } : {}),
        ...(config.oauthProvider !== undefined ? { authProvider: config.oauthProvider } : {}),
      }),
  });
}

export function isTerminalTransportError(error: Error): boolean {
  if (error.name === "UnauthorizedError") return true;
  if (/Maximum reconnection attempts/i.test(error.message)) return true;
  return false;
}

/**
 * The server no longer knows this session, because it restarted or expired it: by the MCP spec, a 404
 * to a request that carries a session id. Only a new connection helps. A 404 to the GET that opens the
 * event stream does not count, since a server without that stream may answer it so.
 */
export function isLostHttpSession(client: Client, error: unknown): boolean {
  return client.transport instanceof StreamableHTTPClientTransport && client.transport.sessionId !== undefined
    && error instanceof SdkHttpError && error.status === 404 && error.code !== SdkErrorCode.ClientHttpFailedToOpenStream;
}

export function buildMcpHttpHeaders(
  config: MCPHttpConfig,
  envLookup: (name: string) => string | undefined,
): Record<string, string> | undefined {
  const headers: Record<string, string> = { ...config.headers };
  if (config.bearerTokenEnvVar !== undefined) {
    const token = envLookup(config.bearerTokenEnvVar);
    if (token === undefined || token.length === 0) {
      throw new Error(`MCP HTTP bearer token env var "${config.bearerTokenEnvVar}" is not set or is empty.`);
    }
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "authorization") delete headers[key];
    }
    headers["Authorization"] = `Bearer ${token}`;
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}
