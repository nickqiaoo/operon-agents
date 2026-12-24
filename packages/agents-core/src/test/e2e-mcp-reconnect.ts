import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  LocalEnvironment,
  ListenerSink,
  SteerBus,
} from "../index.ts";
import { provisionCapability, type TestSessionWiring } from "./faux.ts";
import {
  DEFAULT_RECONNECT_POLICY,
  mcpServersCapability,
  type McpOAuthService,
  type McpServersCapabilityOptions,
  type McpServersHandle,
  type McpServerView,
  type McpTimer,
  type MCPTransport,
  type MCPTool,
  type MCPToolResult,
} from "../mcp/index.ts";
import type { UnexpectedCloseListener } from "../mcp/types.ts";
import type { McpServerConfig } from "../config/index.ts";

const checks: Array<[string, boolean]> = [];
function check(label: string, ok: boolean): void {
  checks.push([label, ok]);
  console.log(ok ? `✅ ${label}` : `❌ ${label}`);
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

class ControlledTransport implements MCPTransport {
  readonly name: string;
  connectShouldFail = false;
  failure: string | undefined;
  closed = false;
  private open = false;
  private closeListener: UnexpectedCloseListener | undefined;
  constructor(name: string) {
    this.name = name;
  }
  async connect(): Promise<void> {
    if (this.failure !== undefined) throw new Error(this.failure);
    if (this.connectShouldFail) throw new Error(`connect refused for ${this.name}`);
    this.open = true;
  }
  async close(): Promise<void> {
    this.open = false;
    this.closed = true;
  }
  async listTools(): Promise<readonly MCPTool[]> {
    if (!this.open) throw new Error("not open");
    return [{ name: "tool", inputSchema: { type: "object" } }];
  }
  async callTool(): Promise<MCPToolResult> {
    return { content: [] };
  }
  onUnexpectedClose(listener: UnexpectedCloseListener): void {
    this.closeListener = listener;
  }
  drop(): void {
    this.open = false;
    this.closeListener?.({ error: new Error("socket closed") });
  }
}

// A transport whose connect() can be held open, then released or failed on command —
// lets a test overlap two in-flight attempts deterministically.
class GatedTransport implements MCPTransport {
  readonly name: string;
  open = false;
  private closeListener: UnexpectedCloseListener | undefined;
  private gate: { resolve: () => void; reject: (e: Error) => void } | undefined;
  private readonly autoConnect: boolean;
  constructor(name: string, autoConnect: boolean) {
    this.name = name;
    this.autoConnect = autoConnect;
  }
  connect(): Promise<void> {
    if (this.autoConnect) {
      this.open = true;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      this.gate = {
        resolve: () => {
          this.open = true;
          resolve();
        },
        reject,
      };
    });
  }
  release(): void {
    this.gate?.resolve();
  }
  fail(): void {
    this.gate?.reject(new Error(`connect failed for ${this.name}`));
  }
  async close(): Promise<void> {
    this.open = false;
  }
  async listTools(): Promise<readonly MCPTool[]> {
    if (!this.open) throw new Error("not open");
    return [{ name: "tool", inputSchema: { type: "object" } }];
  }
  async callTool(): Promise<MCPToolResult> {
    return { content: [] };
  }
  onUnexpectedClose(listener: UnexpectedCloseListener): void {
    this.closeListener = listener;
  }
  drop(): void {
    this.open = false;
    this.closeListener?.({ error: new Error("dropped") });
  }
}

// A manual reconnect() firing while a scheduled attempt is still awaiting connect() used
// to let the loser's cleanup tear down the winner's live connection (and leak the loser's).
// Identity-guarded attempt() must keep the winner connected and close only the loser.
async function testSupersededAttempt(wiring: TestSessionWiring): Promise<void> {
  const built: GatedTransport[] = [];
  let gated = false;
  const factory = (name: string): MCPTransport => {
    const t = new GatedTransport(name, !gated);
    built.push(t);
    return t;
  };
  const { timer, fire, pending } = makeTimer();
  const configs: Record<string, McpServerConfig> = { srv: { transport: "http", url: "http://srv.example" } };
  const cap = mcpServersCapability(configs, {
    transportFactory: factory,
    reconnectPolicy: { maxRetries: 3, initialDelayMs: 100, maxDelayMs: 1000, factor: 2 },
    timer,
  });
  const handle = (await provisionCapability(cap, wiring)).service as McpServersHandle; // t0 auto-connects
  const t0 = built[0]!;

  gated = true; // subsequent connects are held open until released/failed
  t0.drop(); // schedules a reconnect
  fire(); // runScheduledReconnect → attempt A, now parked on t1.connect()
  await flush();
  const t1 = built[1]!;

  const reconnecting = handle.reconnect("srv"); // closes t1, starts attempt B parked on t2.connect()
  await flush();
  const t2 = built[2]!;

  t2.release(); // attempt B (the intended winner) connects
  await flush();
  await reconnecting;
  t1.fail(); // attempt A's connect finally rejects → its catch runs LAST
  await flush();

  check(
    "superseded: winner stays connected — the losing attempt's catch did not tear it down",
    handle.list()[0]?.status === "connected" && t2.open === true,
  );
  check("superseded: the superseded attempt's transport is closed, not leaked", t1.open === false);
  check("superseded: the superseded attempt schedules no retry", pending.length === 0);
  await handle.shutdown();
}

function makeTimer(): { timer: McpTimer; pending: Array<{ fn: () => void; ms: number }>; fire(): number } {
  const pending: Array<{ fn: () => void; ms: number }> = [];
  const timer: McpTimer = {
    setTimeout: (fn, ms) => {
      const handle = { fn, ms };
      pending.push(handle);
      return handle;
    },
    clearTimeout: (handle) => {
      const i = pending.indexOf(handle as { fn: () => void; ms: number });
      if (i >= 0) pending.splice(i, 1);
    },
  };
  return {
    timer,
    pending,
    fire: () => {
      const next = pending.shift();
      if (next === undefined) throw new Error("no pending timer");
      next.fn();
      return next.ms;
    },
  };
}

/** Moves the clock, for how long a connection has held. */
const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;
const later = (ms: number): void => { skew += ms; };

/** One server on a controlled transport and a fake timer, already connected. */
async function connected(wiring: TestSessionWiring, config: McpServerConfig, options: McpServersCapabilityOptions = {}) {
  const built: ControlledTransport[] = [];
  const state = { failure: undefined as string | undefined };
  const { timer, pending, fire } = makeTimer();
  const cap = mcpServersCapability({ srv: config }, {
    ...options,
    timer,
    transportFactory: (name) => {
      const transport = new ControlledTransport(name);
      if (state.failure !== undefined) transport.failure = state.failure;
      built.push(transport);
      return transport;
    },
  });
  const handle = (await provisionCapability(cap, wiring)).service as McpServersHandle;
  return { handle, built, state, pending, fire, drop: () => built.at(-1)!.drop(), status: () => handle.list()[0]?.status };
}

const HTTP: McpServerConfig = { transport: "http", url: "http://srv.example" };
const STDIO: McpServerConfig = { transport: "stdio", command: "srv" };

async function testDefaults(wiring: TestSessionWiring, warnings: string[]): Promise<void> {
  {
    const srv = await connected(wiring, HTTP);
    warnings.length = 0;
    srv.state.failure = "connection refused";
    srv.drop();
    const delays: number[] = [];
    while (srv.pending.length > 0) { delays.push(srv.fire()); await flush(); }
    check("default: an http server is retried 5 times, from 1s", delays.join(",") === "1000,2000,4000,8000,16000");
    check("default: retries that fail the same way warn once", warnings.filter((m) => m.includes("connection refused")).length === 1);
    check("default: the drop and giving up are each reported", warnings.length === 3 && warnings.at(-1)!.includes("gave up reconnecting"));
    check("default: a transport that dropped is closed", srv.built[0]!.closed);
    await srv.handle.shutdown();
  }
  for (const [label, config, options] of [
    ["an stdio server stays down", STDIO, {}],
    ["`false` turns it off", HTTP, { reconnectPolicy: false }],
  ] as const) {
    const srv = await connected(wiring, config, options);
    srv.drop();
    check(`default: ${label}`, srv.pending.length === 0 && srv.status() === "failed");
    await srv.handle.shutdown();
  }
  {
    const srv = await connected(wiring, STDIO, { reconnectPolicy: DEFAULT_RECONNECT_POLICY });
    srv.drop();
    check("default: a policy given explicitly covers stdio", srv.pending.length === 1);
    await srv.handle.shutdown();
  }
}

// A server that accepts every connection and drops it at once must not be retried forever.
async function testFlapping(wiring: TestSessionWiring): Promise<void> {
  const srv = await connected(wiring, HTTP);
  const delays: number[] = [];
  srv.drop();
  while (srv.pending.length > 0 && delays.length < 20) {
    delays.push(srv.fire());
    await flush();
    srv.drop();
  }
  check("flapping: gives up when no connection holds", delays.length === 5 && srv.status() === "failed");
  await srv.handle.reconnect("srv");
  later(DEFAULT_RECONNECT_POLICY.maxDelayMs);
  srv.drop();
  check("flapping: a connection that held starts over", srv.pending[0]?.ms === 1000);
  await srv.handle.shutdown();
}

async function testNeedsAuth(wiring: TestSessionWiring): Promise<void> {
  const oauthService = { hasTokens: () => false } as unknown as McpOAuthService;
  const srv = await connected(wiring, HTTP, { oauthService });
  srv.state.failure = "401 Unauthorized";
  srv.drop();
  srv.fire();
  await flush();
  check("needs-auth: waits for the user instead of retrying", srv.status() === "needs-auth" && srv.pending.length === 0);
  await srv.handle.shutdown();
}

/** A real http server with sessions and no event stream, so nothing but a request can tell that it restarted. */
async function httpServer(options: { sessions: boolean; getStatus: number }) {
  const known = new Map<string, StreamableHTTPServerTransport>();
  const state = { missing: false, connects: 0 };
  const http = createServer((req, res) => {
    void (async () => {
      if (req.method === "GET") return void res.writeHead(options.getStatus).end();
      const id = req.headers["mcp-session-id"];
      let transport = typeof id === "string" ? known.get(id) : undefined;
      if (state.missing || (id !== undefined && transport === undefined)) {
        return void res.writeHead(404, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null }));
      }
      if (transport === undefined) {
        state.connects += 1;
        const server = new Server({ name: "srv", version: "0.0.0" }, { capabilities: { tools: {} } });
        server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "tool", inputSchema: { type: "object", properties: {} } }] }));
        server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: "text", text: "ran" }] }));
        const created = new StreamableHTTPServerTransport(options.sessions
          ? { sessionIdGenerator: () => randomUUID(), onsessioninitialized: (session) => { known.set(session, created); } }
          : { sessionIdGenerator: undefined });
        await server.connect(created);
        transport = created;
      }
      await transport.handleRequest(req, res);
    })().catch(() => { if (!res.headersSent) res.writeHead(500).end(); });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  return {
    state,
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`,
    forgetSessions: () => known.clear(),
    close: async () => { http.closeAllConnections(); await new Promise<void>((resolve) => http.close(() => resolve())); },
  };
}

async function testLostSession(wiring: TestSessionWiring): Promise<void> {
  const open = async (server: Awaited<ReturnType<typeof httpServer>>) => {
    const { timer, pending, fire } = makeTimer();
    const cap = mcpServersCapability({ srv: { transport: "http", url: server.url } }, { timer });
    const handle = (await provisionCapability(cap, wiring)).service as McpServersHandle;
    const call = () => handle.current!("srv")!.callTool("tool", {}).then((result) => JSON.stringify(result.content), (error: Error) => error.message);
    return { handle, pending, fire, call, status: () => handle.list()[0]?.status };
  };
  {
    // 404 to the GET as well: that alone says nothing about the session.
    const server = await httpServer({ sessions: true, getStatus: 404 });
    const srv = await open(server);
    check("lost session: a server without an event stream stays connected",
      (await srv.call()).includes("ran") && srv.status() === "connected" && srv.pending.length === 0);
    server.forgetSessions();
    const failure = await srv.call();
    check("lost session: the call says why it failed", failure.includes("connection was lost") && failure.includes("Session not found"));
    check("lost session: a reconnect is scheduled", srv.status() === "failed" && srv.pending.length === 1 && srv.pending[0]!.ms === 1000);
    const back = new Promise<void>((resolve) => { srv.handle.onStatusChange((view) => { if (view.status === "connected") resolve(); }); });
    srv.fire();
    await back;
    check("lost session: calls work on the new one", (await srv.call()).includes("ran") && server.state.connects >= 2);
    await srv.handle.shutdown();
    await server.close();
  }
  {
    const server = await httpServer({ sessions: false, getStatus: 405 });
    const srv = await open(server);
    server.state.missing = true;
    await srv.call();
    server.state.missing = false;
    check("lost session: a 404 without a session is only a failed call",
      srv.status() === "connected" && srv.pending.length === 0 && (await srv.call()).includes("ran"));
    await srv.handle.shutdown();
    await server.close();
  }
}

async function main(): Promise<void> {
  const environment = new LocalEnvironment(process.cwd());
  const events = new ListenerSink();
  const warnings: string[] = [];
  events.subscribe((e) => {
    if (e.type === "warning") warnings.push(e.message);
  });
  const wiring: TestSessionWiring = { environment, events, steer: new SteerBus() };

  const built: ControlledTransport[] = [];
  let failNextConnects = 0;
  const factory = (name: string): MCPTransport => {
    const t = new ControlledTransport(name);
    if (failNextConnects > 0) {
      t.connectShouldFail = true;
      failNextConnects -= 1;
    }
    built.push(t);
    return t;
  };
  const current = (): ControlledTransport => built[built.length - 1]!;

  const { timer, pending, fire } = makeTimer();
  const configs: Record<string, McpServerConfig> = { srv: { transport: "http", url: "http://srv.example" } };
  const cap = mcpServersCapability(configs, {
    transportFactory: factory,
    reconnectPolicy: { maxRetries: 3, initialDelayMs: 100, maxDelayMs: 1000, factor: 2 },
    timer,
  });
  // The provision connects on create and hands back the handle, so the listener below sees
  // every transition from the first drop on (the initial connect is asserted by status).
  const transitions: McpServerView[] = [];
  const opened = await provisionCapability(cap, wiring);
  const handle = opened.service as McpServersHandle;
  const unsub = handle.onStatusChange((v) => transitions.push(v));
  check("status: initial connect → connected", handle.list()[0]?.status === "connected");

  // 1. Drop → schedule reconnect (delay = initial 100). Reconnect succeeds.
  current().drop();
  check("drop: status flips to failed", handle.list()[0]?.status === "failed");
  check("drop: a reconnect timer is scheduled at the initial delay", pending.length === 1 && pending[0]!.ms === 100);
  const d0 = fire();
  await flush();
  check("reconnect: recovered to connected after backoff", d0 === 100 && handle.list()[0]?.status === "connected");
  check("onStatusChange: fired failed → connected transitions", transitions.some((t) => t.status === "failed") && transitions.some((t) => t.status === "connected"));

  // 2. Backoff growth: next two reconnect attempts fail, the third succeeds → delays 100,200,400.
  const delays: number[] = [];
  later(1000); // the connection held, so the count starts over
  failNextConnects = 2;
  current().drop();
  delays.push(fire()); // 100 → attempt fails → reschedule
  await flush();
  delays.push(fire()); // 200 → attempt fails → reschedule
  await flush();
  delays.push(fire()); // 400 → attempt succeeds
  await flush();
  check("backoff: delays grow initial·factor^n (100,200,400)", delays.join(",") === "100,200,400");
  check("backoff: recovered to connected after the flaky retries", handle.list()[0]?.status === "connected");

  // 3. Give up after maxRetries (3) consecutive failures.
  warnings.length = 0;
  later(1000);
  failNextConnects = 99; // every reconnect fails
  current().drop();
  fire(); await flush(); // attempt 1 fail
  fire(); await flush(); // attempt 2 fail
  fire(); await flush(); // attempt 3 fail → gave up (no further schedule)
  check("giveup: no further reconnect scheduled after maxRetries", pending.length === 0);
  check("giveup: stays failed", handle.list()[0]?.status === "failed");
  check("giveup: emitted a 'gave up' warning", warnings.some((m) => m.includes("gave up reconnecting")));

  // 4. Recover, then test unsubscribe + shutdown.
  failNextConnects = 0;
  await handle.reconnect("srv");
  check("manual reconnect: resets backoff and reconnects", handle.list()[0]?.status === "connected");

  const before = transitions.length;
  unsub();
  current().drop(); // a transition the unsubscribed listener must NOT see
  check("onStatusChange: unsubscribe stops notifications", transitions.length === before);
  // The drop above scheduled a reconnect; shutdown must cancel it.
  const pendingBeforeShutdown = pending.length;
  await handle.shutdown();
  await handle.shutdown(); // idempotent
  check("shutdown: cancels the pending reconnect timer", pendingBeforeShutdown === 1 && pending.length === 0);
  // Firing a stale timer (if any leaked) must not revive the server.
  check("shutdown: server stays down", handle.list()[0]?.status === "failed");

  await testSupersededAttempt(wiring);
  await testDefaults(wiring, warnings);
  await testFlapping(wiring);
  await testNeedsAuth(wiring);
  await testLostSession(wiring);

  const passed = checks.filter(([, ok]) => ok).length;
  const total = checks.length;
  console.log(`\n${passed}/${total} checks passed`);
  if (passed === total) {
    console.log("✅ MCP RECONNECT E2E PASS — onStatusChange + backoff (grow/giveup) + unsubscribe + shutdown");
  } else {
    console.log("❌ MCP RECONNECT E2E FAIL");
    process.exit(1);
  }
}

main().catch((error) => {
  console.error("❌ MCP RECONNECT E2E ERROR:", error);
  process.exit(1);
});
