/** An http MCP server restarts or expires the session: the call that finds out runs again on a new one. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemorySessionRepository, type Message } from "operon-agents-core";
import { mcpServersCapability, type ReconnectPolicy } from "operon-agents-core/mcp";
import { defaultCapabilities } from "../src/advanced.ts";
import { createHarness } from "../src/index.ts";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "./faux.ts";

const root = await mkdtemp(join(tmpdir(), "mcp-lost-session-"));
process.env.HOME = process.env.USERPROFILE = join(root, "home");

interface Rpc { id?: number; method: string; params?: { protocolVersion?: string } }

/** Speaks just enough of the protocol, with sessions and without an event stream. */
class HttpMcp {
  sessions = new Set<string>();
  ran = 0;
  connects = 0;
  annotations: Record<string, unknown> = { readOnlyHint: true };
  /** Forgets the session at every call. */
  amnesia = false;
  refuseConnects = false;
  /** Accepts a call and never answers it. */
  hang = false;
  /** Holds a connect back until this settles. */
  gate: Promise<void> | undefined;
  onConnect = () => {};
  private readonly http = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      if (req.method !== "POST") return void res.writeHead(405).end();
      const rpc = JSON.parse(Buffer.concat(chunks).toString()) as Rpc;
      const send = (status: number, body: object, headers = {}) =>
        void res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id ?? null, ...body }));
      if (rpc.method === "initialize") {
        this.onConnect();
        await this.gate;
        if (this.refuseConnects) return void res.writeHead(503).end();
        const id = randomUUID();
        this.sessions.add(id);
        this.connects += 1;
        return send(200, { result: { protocolVersion: rpc.params!.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "docs", version: "0" } } }, { "mcp-session-id": id });
      }
      if (req.headers["mcp-session-id"] === undefined) return send(400, { error: { code: -32600, message: "No session" } });
      if (rpc.method === "tools/call" && this.amnesia) this.sessions.clear();
      if (!this.sessions.has(String(req.headers["mcp-session-id"]))) return send(404, { error: { code: -32001, message: "Session not found" } });
      if (rpc.id === undefined) return void res.writeHead(202).end();
      if (rpc.method === "tools/list") return send(200, { result: { tools: [{ name: "find", inputSchema: { type: "object", properties: {} }, annotations: this.annotations }] } });
      if (rpc.method !== "tools/call") return send(200, { result: {} });
      this.ran += 1;
      if (!this.hang) send(200, { result: { content: [{ type: "text", text: `ran ${this.ran}` }] } });
    })().catch(() => res.destroy());
  });
  async listen() {
    await new Promise<void>((resolve) => this.http.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.http.address() as AddressInfo).port}/mcp`;
  }
  kill() { this.http.closeAllConnections(); }
  async close() { this.kill(); await new Promise<void>((resolve) => this.http.close(() => resolve())); }
}

const textOf = (message: Message) => typeof message.content === "string" ? message.content
  : message.content.map((part) => part.type === "text" ? part.text : "").join("");

async function withSession(
  reconnectPolicy: ReconnectPolicy | false | undefined,
  test: (server: HttpMcp, at: { call(count?: number): Promise<string[]>; status(): string; abort(): void }) => Promise<void>,
) {
  const server = new HttpMcp();
  const url = await server.listen();
  const faux = registerFauxProvider();
  const { modelManager, config: base } = faux.harnessModel();
  let messages: readonly Message[] = [];
  const stop = new AbortController();
  const harness = createHarness({
    modelManager, config: { workDir: root, defaults: { ...base.defaults, permission: { mode: "yolo" } } },
    infrastructure: async () => ({ sessionRepository: new MemorySessionRepository() }),
    sessionCapabilities: (ctx) => [
      ...defaultCapabilities(ctx),
      mcpServersCapability({ docs: { transport: "http", url } }, { ...(reconnectPolicy !== undefined ? { reconnectPolicy } : {}) }),
      { name: "spy", hooks: { beforeModelRequest: async ({ request }) => { messages = [...request.messages]; return undefined; } } },
    ],
  });
  try {
    const session = await harness.sessions.create({});
    await test(server, {
      status: () => session.mcp!.list()[0]!.status,
      abort: () => stop.abort(),
      async call(count = 1) {
        const from = messages.length;
        faux.setResponses([
          fauxAssistantMessage(Array.from({ length: count }, () => fauxToolCall("mcp__docs__find", {})), { stopReason: "toolUse" }),
          fauxAssistantMessage("ok"),
        ]);
        await session.prompt("call", { signal: stop.signal });
        return messages.slice(from).filter((message) => message.role === "toolResult").map(textOf);
      },
    });
  } finally {
    await harness.close();
    await server.close();
  }
}

const cases: Record<string, () => Promise<void>> = {
  "the call runs once, on the new connection": () => withSession(undefined, async (server, at) => {
    assert.deepEqual(await at.call(), ["ran 1"]);
    server.sessions.clear();
    const started = Date.now();
    assert.deepEqual(await at.call(2), ["ran 2", "ran 3"]);
    assert.ok(Date.now() - started < 900, "does not wait for the backoff");
    assert.deepEqual([server.connects, at.status()], [2, "connected"]);
  }),
  "it is sent again once only": () => withSession(undefined, async (server, at) => {
    server.amnesia = true;
    const [result] = await at.call();
    assert.match(result!, /the connection was lost: .*Session not found/);
    assert.deepEqual([server.ran, server.connects], [0, 2]);
  }),
  "a server that cannot be reached again fails the call": () => withSession(undefined, async (server, at) => {
    await at.call();
    server.sessions.clear();
    server.refuseConnects = true;
    assert.match((await at.call())[0]!, /the connection was lost: .*Session not found/);
    assert.equal(server.ran, 1);
  }),
  "not when reconnecting is off": () => withSession(false, async (server, at) => {
    await at.call();
    server.sessions.clear();
    assert.match((await at.call())[0]!, /the connection was lost: .*Session not found/);
    assert.deepEqual([server.ran, server.connects, at.status()], [1, 1, "failed"]);
  }),
  "not on a tool that now has other side effects": () => withSession(undefined, async (server, at) => {
    await at.call();
    server.sessions.clear();
    server.annotations = { destructiveHint: true };
    assert.match((await at.call())[0]!, /the connection was lost/);
    assert.deepEqual([server.ran, server.connects], [1, 2]);
  }),
  "not a call that may have run": () => withSession(undefined, async (server, at) => {
    await at.call();
    server.hang = true;
    const pending = at.call();
    while (server.ran < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    server.sessions.clear();
    server.kill();
    assert.match((await pending)[0]!, /failed/);
    assert.equal(server.ran, 2);
  }),
  "an abort does not wait for the reconnect": () => withSession(undefined, async (server, at) => {
    await at.call();
    server.sessions.clear();
    let open = () => {};
    server.gate = new Promise((resolve) => { open = resolve; });
    const connecting = new Promise<void>((resolve) => { server.onConnect = resolve; });
    const pending = at.call();
    await connecting;
    at.abort();
    await pending;
    assert.equal(server.ran, 1);
    open();
  }),
};

try {
  for (const [name, test] of Object.entries(cases)) {
    await test();
    console.log(`✅ ${name}`);
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
