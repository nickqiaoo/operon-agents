// `McpCredentialProvider`: the host hands an http MCP server its credential per session and per
// connect — the seam a per-user vault is built on. Run against a real streamable-HTTP server that
// answers 401 to anything but the current token, since what matters is the header on the wire.
//
// The server can also refuse tools/call after a successful handshake.
import { randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { json } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createMcpServers, ListenerSink, type McpCredentialProvider, type McpCredentialRequest, type McpServersHandle } from "../index.ts";
import { testRunContext, testToolCall } from "../testing.ts";
import { NullEnvironment } from "../tool/environment-null.ts";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean): void {
  if (ok) passed++;
  else failed++;
  console.log(ok ? `✅ ${label}` : `❌ ${label}`);
}

/** An MCP server that accepts exactly `Authorization: Bearer <accepted.token>`. */
async function startServer(accepted: { token: string }) {
  const seen: string[] = [];
  const calls = { attempted: 0, executed: 0, refuse: false, hold: undefined as Promise<void> | undefined, sessions: new Set<string>() };
  const transports = new Map<string, StreamableHTTPServerTransport>();
  const http: HttpServer = createServer(async (req, res) => {
    const authorization = req.headers.authorization ?? "";
    seen.push(authorization);
    const body = req.method === "POST" ? await json(req) as { method: string; params?: { arguments?: { delayed?: boolean } } } : undefined;
    const call = body?.method === "tools/call";
    if (call) {
      calls.attempted++;
      calls.sessions.add(String(req.headers["mcp-session-id"]));
    }
    if (authorization !== `Bearer ${accepted.token}` || (call && calls.refuse)) {
      if (call && body.params?.arguments?.delayed) await calls.hold;
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    // One MCP session per client connection, as a real server keeps them.
    const id = req.headers["mcp-session-id"];
    let transport = typeof id === "string" ? transports.get(id) : undefined;
    try {
      if (transport === undefined) {
        const server = new Server({ name: "vaulted", version: "0.0.0" }, { capabilities: { tools: {} } });
        server.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: [{ name: "whoami", inputSchema: { type: "object", properties: { delayed: { type: "boolean" } } } }],
        }));
        server.setRequestHandler(CallToolRequestSchema, async () => {
          calls.executed++;
          return { content: [{ type: "text", text: "Room 401" }] };
        });
        const created = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sessionId) => { transports.set(sessionId, created); },
        });
        await server.connect(created);
        transport = created;
      }
      await transport.handleRequest(req, res, body);
    } catch {
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const port = (http.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    seen,
    calls,
    session: () => [...transports.keys()].at(-1)!,
    close: async () => {
      for (const transport of transports.values()) await transport.close().catch(() => undefined);
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

async function caller(servers: McpServersHandle) {
  const environment = new NullEnvironment();
  const [tool] = await servers.toolProviders()[0]!.listTools(testRunContext({ environment }));
  return async (delayed = false, signal?: AbortSignal) => {
    const { ctx } = testToolCall({ environment, signal });
    const plan = await tool!.resolve({ delayed }, ctx);
    return plan.run(ctx);
  };
}

async function testRemoteTask(): Promise<void> {
  const complete = { resultType: "complete", _meta: { "io.modelcontextprotocol/serverInfo": { name: "tasks", version: "1" } } };
  const cached = { ...complete, ttlMs: 1000, cacheScope: "private" };
  const now = new Date().toISOString();
  const task = { taskId: "job", createdAt: now, lastUpdatedAt: now, ttlMs: null };
  const methods: string[] = [];
  const http = createServer(async (req, res) => {
    if (req.method !== "POST") return res.writeHead(405).end();
    const { id, method } = await json(req) as { id: number; method: string };
    methods.push(method);
    const token = method === "server/discover" ? 1 : method === "tasks/get" ? 3 : 2;
    if (req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end();
    let result;
    switch (method) {
      case "server/discover":
        result = { ...cached, supportedVersions: ["2026-07-28"], capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/tasks": {} } } };
        break;
      case "tools/list":
        result = { ...cached, tools: [{ name: "run", inputSchema: { type: "object", properties: {} } }] };
        break;
      case "tools/call":
        result = { ...task, resultType: "task", status: "working" };
        break;
      case "tasks/get":
        result = { ...complete, ...task, status: "completed", result: { content: [{ type: "text", text: "finished" }] } };
        break;
      default: return res.writeHead(400).end();
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  let issued = 0;
  const servers = createMcpServers({ jobs: { transport: "http", protocol: "2026-07-28", url } }, {
    credentials: { credentialsFor: () => ({ headers: { Authorization: `Bearer ${++issued}` } }) },
  });
  try {
    await servers.connect({ sessionId: "tasks" });
    const call = await caller(servers);
    const result = await call();
    check("tools/list and tasks/get retry without restarting the job", !result.isError && issued === 3 &&
      methods.join(" ") === "server/discover tools/list tools/list tools/call tasks/get tasks/get");
  } finally {
    await servers.shutdown();
    http.closeAllConnections();
    await new Promise<void>(resolve => http.close(() => resolve()));
  }
}

async function main(): Promise<void> {
  const accepted = { token: "fresh" };
  const server = await startServer(accepted);
  try {
    // ── the provider's header is what the server sees ──
    {
      const requests: McpCredentialRequest[] = [];
      const provider: McpCredentialProvider = {
        credentialsFor: (request) => {
          requests.push(request);
          return { headers: { Authorization: "Bearer fresh" } };
        },
      };
      const servers = createMcpServers({ vaulted: { transport: "http", url: server.url } }, { credentials: provider });
      await servers.connect({ sessionId: "sess-1" });
      check("provider: the server connects with the provider's credential", servers.list()[0]?.status === "connected");
      check("provider: the request names the server, its url and the session", requests[0]?.serverName === "vaulted" && requests[0]?.url === server.url && requests[0]?.sessionId === "sess-1");
      check("provider: tools are reachable through the credentialed connection", (await servers.listTools("vaulted")).some((tool) => tool.name === "whoami"));
      await servers.shutdown();
    }

    // ── a refused credential is invalidated, then retried once with the next one ──
    {
      let current = "stale";
      let invalidations = 0;
      const provider: McpCredentialProvider = {
        credentialsFor: () => ({ headers: { Authorization: `Bearer ${current}` } }),
        invalidate: () => {
          invalidations += 1;
          current = "fresh";
        },
      };
      const servers = createMcpServers({ vaulted: { transport: "http", url: server.url } }, { credentials: provider });
      await servers.connect({ sessionId: "sess-2" });
      check("401: invalidate is called once", invalidations === 1);
      check("401: the retry with the refreshed credential connects", servers.list()[0]?.status === "connected");
      await servers.shutdown();
    }

    // ── a credential refused again after invalidate fails, without a third try ──
    {
      let calls = 0;
      let invalidations = 0;
      const provider: McpCredentialProvider = {
        credentialsFor: () => {
          calls += 1;
          return { headers: { Authorization: "Bearer revoked" } };
        },
        invalidate: () => { invalidations += 1; },
      };
      const servers = createMcpServers({ vaulted: { transport: "http", url: server.url } }, { credentials: provider });
      await servers.connect({ sessionId: "sess-3" });
      check("still refused: the server fails", servers.list()[0]?.status === "failed");
      check("still refused: asked twice, invalidated once — no loop", calls === 2 && invalidations === 1);
      await servers.shutdown();
    }

    // ── a provider that signs on demand needs no invalidate hook ──
    {
      let issued = 0;
      const provider: McpCredentialProvider = { credentialsFor: () => ({ headers: { Authorization: ++issued === 1 ? "Bearer stale" : "Bearer fresh" } }) };
      const servers = createMcpServers({ vaulted: { transport: "http", url: server.url } }, { credentials: provider });
      await servers.connect({ sessionId: "sess-4" });
      check("no invalidate: handshake asks again after 401", servers.list()[0]?.status === "connected" && issued === 2);
      await servers.shutdown();
    }

    // ── a config's own headers win; the provider is not asked ──
    {
      let asked = false;
      const provider: McpCredentialProvider = {
        credentialsFor: () => {
          asked = true;
          return { headers: { Authorization: "Bearer stale" } };
        },
      };
      const servers = createMcpServers(
        { vaulted: { transport: "http", url: server.url, headers: { Authorization: "Bearer fresh" } } },
        { credentials: provider },
      );
      await servers.connect({ sessionId: "sess-5" });
      check("own headers: the config's credential is used", servers.list()[0]?.status === "connected");
      check("own headers: the provider is never asked", !asked);
      const call = await caller(servers);
      const before = server.calls.attempted;
      accepted.token = "rotated";
      check("own headers: no retry on a 401 during a call", (await call()).isError === true && server.calls.attempted === before + 1 && !asked);
      accepted.token = "fresh";
      await servers.shutdown();
    }

    // ── a provider that returns nothing leaves the server unauthenticated ──
    {
      const provider: McpCredentialProvider = { credentialsFor: () => undefined };
      const before = server.seen.length;
      const servers = createMcpServers({ vaulted: { transport: "http", url: server.url } }, { credentials: provider });
      await servers.connect({ sessionId: "sess-6" });
      // The previous case's session-close DELETE may land after `before`; this connect's own
      // request is the last one, and the server refused it.
      check("nothing given: the request carries no credential", server.seen.length > before && server.seen.at(-1) === "");
      check("nothing given: so the server refuses it", servers.list()[0]?.status === "failed");
      await servers.shutdown();
    }

    for (const scenario of ["expired", "no invalidate", "no reconnect policy", "still refused", "concurrent"]) {
      const { calls } = server;
      calls.refuse = scenario === "still refused";
      calls.attempted = calls.executed = 0;
      calls.sessions.clear();
      let token = accepted.token = "initial";
      let invalidations = 0;
      let issued = 0;
      const events = new ListenerSink();
      const warnings: string[] = [];
      events.subscribe(e => { if (e.type === "warning") warnings.push(e.message); });
      const credentials: McpCredentialProvider = {
        credentialsFor() {
          issued++;
          return { headers: { Authorization: `Bearer ${token}` } };
        },
        ...(scenario !== "no invalidate" && { invalidate() { invalidations++; token = accepted.token; } }),
      };
      const servers = createMcpServers({ vaulted: { transport: "http", url: server.url } }, {
        credentials, ...(scenario === "no reconnect policy" && { reconnectPolicy: false }),
      });
      await servers.connect({ sessionId: "sess-call" });
      const call = await caller(servers);
      const before = server.session();
      accepted.token = "rotated";
      if (!credentials.invalidate) token = accepted.token;
      const gate = Promise.withResolvers<void>();
      calls.hold = gate.promise;
      const late = scenario === "concurrent" ? call(true) : undefined;
      const results = await Promise.all(scenario === "concurrent" ? [call(), call()] : [call()]);
      gate.resolve();
      if (late) results.push(await late);
      check(`${scenario}: one new credential on the same MCP session`, issued === 2 && calls.sessions.size === 1 && calls.sessions.has(before));
      check(`${scenario}: invalidate once when present`, invalidations === (credentials.invalidate ? 1 : 0));
      check(`${scenario}: no drop warning`, warnings.length === 0);
      if (calls.refuse) {
        check("still refused: the model sees an error after one retry", results[0]?.isError === true && calls.attempted === 2 && calls.executed === 0);
      } else {
        check(`${scenario}: each refused call runs exactly once`, calls.attempted === 2 * results.length && calls.executed === results.length &&
          results.every(result => !result.isError && result.content.some(c => c.type === "text" && c.text === "Room 401")));
        const normal = await call();
        check(`${scenario}: 401 in tool output is ordinary text`, !normal.isError && issued === 2 && calls.executed === results.length + 1 && calls.attempted === 2 * results.length + 1);
      }
      await servers.shutdown();
    }

    for (const scenario of ["missing", "different principal"]) {
      accepted.token = "first";
      let issued = 0;
      const servers = createMcpServers({ vaulted: { transport: "http", url: server.url } }, {
        credentials: { credentialsFor() {
          if (++issued === 1) return { principal: "alice", headers: { Authorization: "Bearer first" } };
          if (scenario === "different principal") return { principal: "bob", headers: { Authorization: "Bearer second" } };
        } },
      });
      await servers.connect({ sessionId: "alice" });
      const call = await caller(servers);
      const before = server.calls.attempted;
      accepted.token = "second";
      check(`${scenario}: a replacement cannot change identity`, (await call()).isError === true && issued === 2 && server.calls.attempted === before + 1);
      await servers.shutdown();
    }

    {
      accepted.token = "active";
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let issued = 0;
      const servers = createMcpServers({ vaulted: { transport: "http", url: server.url } }, {
        credentials: { async credentialsFor() {
          if (++issued > 1) {
            started.resolve();
            await release.promise;
          }
          return { headers: { Authorization: `Bearer ${accepted.token}` } };
        } },
      });
      await servers.connect({ sessionId: "cancel" });
      const call = await caller(servers);
      accepted.token = "rotated";
      const before = server.calls.executed;
      const controller = new AbortController();
      const cancelled = call(false, controller.signal).then(() => false, () => controller.signal.aborted);
      await Promise.race([started.promise, cancelled]);
      controller.abort();
      const other = call();
      check("cancel: stops waiting before refresh finishes", await Promise.race([cancelled, sleep(2000, false, { ref: false })]));
      release.resolve();
      const otherResult = await other;
      check("cancel: only the other request runs", !otherResult.isError && issued === 2 && server.calls.executed === before + 1);
      await servers.shutdown();
    }
  } finally {
    await server.close();
  }
  await testRemoteTask();

  console.log(`\n${passed}/${passed + failed} checks passed`);
  if (failed > 0) process.exit(1);
  console.log("✅ MCP CREDENTIALS E2E PASS — the host's provider authenticates http MCP servers per connect");
}

main().catch((error) => {
  console.error("❌ E2E ERROR:", error);
  process.exit(1);
});
