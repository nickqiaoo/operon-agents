/** What a conversation has already sent stays as it was when an MCP server goes away, comes back or changes. */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemorySessionRepository, type McpServerConfig, type Message, type SessionConfig, type ToolSchema } from "operon-agents-core";
import { mcpCapability, mcpServersCapability, serverFromConfig, type MCPTool, type MCPTransport } from "operon-agents-core/mcp";
import { createMcpServers, defaultCapabilities } from "../src/advanced.ts";
import { createHarness } from "../src/index.ts";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "./faux.ts";

const root = await mkdtemp(join(tmpdir(), "prompt-snapshot-"));
process.env.HOME = process.env.USERPROFILE = join(root, "home");

const NAME = "mcp__docs__find";
const textOf = (message: Message) => typeof message.content === "string" ? message.content
  : message.content.map((part) => part.type === "text" ? part.text : "").join("");

/** An MCP server that outlives the harness: the test decides whether it answers and what it offers. */
class Server {
  up = true;
  hang: Promise<void> | undefined;
  tools: MCPTool[] = [{ name: "find", description: "Find docs.", inputSchema: { type: "object", properties: { q: { type: "string" } } } }];
  calls: unknown[] = [];
  answer = { content: [{ type: "text" as const, text: "found" }], isError: false };
  private drops = new Set<() => void>();
  transport(name = "docs"): MCPTransport {
    return {
      name,
      connect: async () => { await this.hang; if (!this.up) throw new Error("connection refused"); },
      close: async () => {},
      listTools: async () => this.tools,
      callTool: async (_tool, args) => { this.calls.push(args); return this.answer; },
      onUnexpectedClose: (listener) => { this.drops.add(() => listener({ error: new Error("socket closed") })); },
    };
  }
  drop() { this.up = false; for (const drop of this.drops) drop(); }
}

type Topology = "own" | "shared" | "custom";

/** `defer`: a model that loads MCP tools through SearchTool instead of declaring them up front. */
async function host(topology: Topology, defer = false) {
  const faux = registerFauxProvider(defer ? { api: "anthropic-messages", provider: "anthropic", models: [{ id: "claude-opus-5-5" }] } : undefined);
  const repository = new MemorySessionRepository();
  const server = new Server();
  const seen: { tools: readonly ToolSchema[]; system: string | undefined; messages: readonly Message[] }[] = [];
  return {
    faux, repository, server, seen,
    async open(id?: string, options: { servers?: Record<string, McpServerConfig>; config?: SessionConfig; wait?: boolean } = {}) {
      const { modelManager, config: base } = faux.harnessModel();
      const servers = options.servers ?? { docs: { transport: "stdio", command: "docs" } };
      const transportFactory = (name: string) => server.transport(name);
      let reconnect: (() => Promise<void>) | undefined;
      const harness = createHarness({
        modelManager, config: { workDir: root, defaults: { ...base.defaults, permission: { mode: "yolo" } } },
        infrastructure: async () => {
          if (topology !== "shared") return { sessionRepository: repository };
          const shared = createMcpServers(servers, { transportFactory });
          const connected = shared.connect({ sessionId: "shared" });
          if (options.wait !== false) await connected;
          reconnect = () => shared.reconnect("docs");
          return { sessionRepository: repository, mcpServers: shared };
        },
        sessionCapabilities: (ctx) => [
          ...defaultCapabilities(ctx),
          ...(topology === "own" && Object.keys(servers).length > 0 ? [mcpServersCapability(servers, { transportFactory })] : []),
          ...(topology === "custom" ? [mcpCapability([serverFromConfig("docs", servers.docs!, { transport: server.transport() })])] : []),
          { name: "spy", hooks: { beforeModelRequest: async ({ request }) => { seen.push({ tools: request.tools ?? [], system: request.systemPrompt, messages: [...request.messages] }); return undefined; } } },
        ],
      });
      const session = id === undefined ? await harness.sessions.create({ config: options.config }) : await harness.sessions.resume(id, options.config && { replaceConfig: options.config });
      const run = async (text: string, ...answers: ReturnType<typeof fauxAssistantMessage>[]) => {
        faux.appendResponses([...answers, fauxAssistantMessage("ok")]);
        const result = await session.prompt(text);
        assert.equal(result.status, "completed", JSON.stringify(result));
        return JSON.stringify(seen.at(-1)!.tools);
      };
      return {
        session, close: () => harness.close(), ask: (text: string) => run(text),
        load: () => run("load", fauxAssistantMessage(fauxToolCall("SearchTool", { query: `select:${NAME}` }), { stopReason: "toolUse" })),
        reconnect: () => reconnect ? reconnect() : session.mcp!.reconnect("docs"),
        /** Call the MCP tool, and return what the model got. */
        async call(args: Record<string, unknown> = {}) {
          await run("call", fauxAssistantMessage(fauxToolCall(NAME, args), { stopReason: "toolUse" }));
          return textOf(seen.at(-1)!.messages.findLast((message) => message.role === "toolResult")!);
        },
      };
    },
  };
}

const names = (tools: string) => (JSON.parse(tools) as ToolSchema[]).map((tool) => tool.name);

async function serverComesAndGoes(topology: Topology) {
  const h = await host(topology);
  let at = await h.open();
  const { id } = at.session;
  const first = await at.ask("hi");
  assert.ok(names(first).includes(NAME));
  assert.equal(await at.call({ q: "a" }), "found");

  // It drops under a running session: the request is the same, a call says why it fails.
  h.server.drop();
  assert.equal(await at.ask("dropped"), first);
  assert.match(await at.call(), /MCP server "docs" is not connected, so "mcp__docs__find" cannot be called now\./);
  await at.close();

  // Still away when the session is opened by another process.
  at = await h.open(id);
  assert.equal(await at.ask("reopened"), first);
  if (topology !== "custom") {
    h.server.up = true;
    await at.reconnect();
    assert.equal(await at.ask("back"), first);
    assert.equal(await at.call({ q: "b" }), "found");
  }
  await at.close();

  // A conversation that never had the tool is not told about it.
  h.server.up = false;
  at = await h.open();
  assert.ok(!names(await at.ask("new")).includes(NAME));
  await at.close();
}

/** What the conversation said about the MCP tool since `from`. */
const toldSince = (h: Awaited<ReturnType<typeof host>>, from: number) => h.seen.at(-1)!.messages.slice(from)
  .filter((message) => message.role === "user").map(textOf).filter((text) => text.includes(NAME));

async function deferredToolsComeAndGo(topology: Topology) {
  const h = await host(topology, true);
  let at = await h.open();
  const { id } = at.session;
  const first = await at.load();
  assert.ok(!names(first).includes(NAME));
  assert.equal(await at.call({ q: "a" }), "found");

  // Away is not removed, and is said once.
  let from = h.seen.at(-1)!.messages.length;
  h.server.drop();
  assert.match(await at.call(), /MCP server "docs" is not connected, so "mcp__docs__find" cannot be called now\./);
  assert.equal(await at.ask("still away"), first);
  const [away, ...more] = toldSince(h, from);
  assert.match(away!, /cannot be called for now[\s\S]*until a later message says they are available again/);
  assert.doesNotMatch(away!, /removed|no longer available/);
  assert.deepEqual(more, []);
  await at.close();

  // Another process cannot connect either: nothing new to say, the same reason for a call.
  from = h.seen.at(-1)!.messages.length;
  at = await h.open(id);
  assert.match(await at.call(), /is not connected.*connection refused/s);
  assert.deepEqual(toldSince(h, from), []);

  h.server.up = true;
  await at.reconnect();
  assert.equal(await at.call({ q: "b" }), "found");
  assert.match(toldSince(h, from).join(), /are available\..*can be called directly/s);
  await at.close();
}

/** Never loaded, so the model only knows the name. */
async function unloadedToolGoesAway() {
  const h = await host("own", true);
  const at = await h.open();
  await at.ask("hi");
  const from = h.seen.at(-1)!.messages.length;
  h.server.drop();
  assert.match(await at.call(), /is not connected/);
  assert.match(toldSince(h, from).join(), /cannot be called for now/);
  h.server.up = true;
  await at.reconnect();
  await at.ask("back");
  assert.match(toldSince(h, from).at(-1)!, /available again.*Load them via SearchTool/s);
  await at.close();
}

/** The server is down as well, which must not make a tool the host took out look like one to wait for. */
async function deferredTakenAwayOnPurpose() {
  const docs: McpServerConfig = { transport: "stdio", command: "docs" };
  const cases: Record<string, { servers?: Record<string, McpServerConfig>; config?: SessionConfig }> = {
    removed: { servers: {} }, disabled: { servers: { docs: { ...docs, enabled: false } } },
    blocked: { servers: { docs: { ...docs, blockedTools: ["find"] } } },
    "disabled tool": { config: { disabledTools: [NAME] } },
  };
  for (const [name, options] of Object.entries(cases)) {
    const h = await host("own", true);
    let at = await h.open();
    const { id } = at.session;
    await at.load();
    await at.close();
    const from = h.seen.at(-1)!.messages.length;
    h.server.up = false;
    at = await h.open(id, options);
    assert.match(await at.call(), /source was removed from this session/, name);
    assert.match(toldSince(h, from).join(), /source has since been removed/, name);
    await at.close();
  }
}

async function stillConnecting() {
  const h = await host("shared");
  let at = await h.open();
  const { id } = at.session;
  const first = await at.ask("hi");
  await at.close();
  let connected = () => {};
  h.server.hang = new Promise((resolve) => { connected = resolve; });
  at = await h.open(id, { wait: false });
  assert.equal(await at.ask("early"), first);
  assert.match(await at.call(), /still connecting.*Try again shortly/);
  connected();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(await at.call(), "found");
  assert.equal(await at.ask("now"), first);
  await at.close();
}

async function takenAwayOnPurpose() {
  const docs: McpServerConfig = { transport: "stdio", command: "docs" };
  const cases: Record<string, Record<string, McpServerConfig>> = {
    removed: {}, disabled: { docs: { ...docs, enabled: false } },
    blocked: { docs: { ...docs, blockedTools: ["find"] } }, "not allowed": { docs: { ...docs, allowedTools: ["other"] } },
  };
  for (const [name, servers] of Object.entries(cases)) for (const up of [true, false]) {
    const h = await host("own");
    let at = await h.open();
    const { id } = at.session;
    const first = await at.ask("hi");
    await at.close();
    h.server.up = up;
    at = await h.open(id, { servers });
    assert.deepEqual(names(await at.ask("back")), names(first).filter((tool) => tool !== NAME), name);
    await at.close();
  }
}

async function definitionsChange() {
  const h = await host("own");
  let at = await h.open();
  const { id } = at.session;
  const first = await at.ask("hi");
  await at.close();
  // Same tool, other text and parameters, and a new tool listed ahead of it.
  h.server.tools = [
    { name: "add", description: "Add docs.", inputSchema: { type: "object", properties: {} } },
    { name: "find", description: "Search.", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
  ];
  at = await h.open(id);
  const second = await at.ask("back");
  // Only an addition, and at the end.
  assert.ok(second.startsWith(first.slice(0, -1)));
  assert.deepEqual(names(second).slice(names(first).length), ["mcp__docs__add"]);
  // The old definition is what the model goes by, so a failed call has to say what is true now.
  h.server.answer = { content: [{ type: "text", text: "query is required" }], isError: true };
  assert.match(await at.call({ q: "a" }), /query is required[\s\S]*changed since this conversation started\. They are now: .*"query"/);
  h.server.answer = { content: [{ type: "text", text: "found" }], isError: false };
  assert.equal(await at.call({ query: "a" }), "found");
  // Not offered any more by a server that is there.
  h.server.tools = h.server.tools.slice(0, 1);
  await at.reconnect();
  assert.equal(await at.ask("fewer"), second);
  assert.match(await at.call(), /connected but does not offer "mcp__docs__find" any more/);

  // A compaction starts over with what is true then.
  at.session.compaction.request();
  h.faux.appendResponses([fauxAssistantMessage("SUMMARY")]);
  const compacted = await at.ask("go on");
  assert.ok(!names(compacted).includes(NAME) && names(compacted).includes("mcp__docs__add"));
  await at.close();
  h.server.up = false;
  at = await h.open(id);
  assert.equal(await at.ask("later"), compacted);
  await at.close();
}

async function frameworkTemplateChanges() {
  // As if the first part of the conversation had run on an older version of the framework.
  const h = await host("own");
  let at = await h.open();
  const { id } = at.session;
  await at.ask("hi");
  await at.close();
  const { store } = (await h.repository.open(id))!;
  const { system } = await store.getState("session:prompt:main") as { system: string };
  const key = `session:prompt-content:${system}`;
  const saved = JSON.parse(await store.getState(key) as string) as { digest: string; builtin: { text: string } };
  saved.digest = "older";
  saved.builtin.text = `OLDER ${saved.builtin.text}`;
  await store.putState(key, JSON.stringify(saved));
  at = await h.open(id);
  await at.ask("back");
  assert.ok(h.seen.at(-1)!.system!.startsWith("OLDER "));
  at.session.compaction.request();
  h.faux.appendResponses([fauxAssistantMessage("SUMMARY")]);
  await at.ask("go on");
  assert.ok(!h.seen.at(-1)!.system!.includes("OLDER "));
  await at.close();
}

try {
  for (const topology of ["own", "shared", "custom"] as const) {
    await serverComesAndGoes(topology);
    console.log(`✅ serverComesAndGoes (${topology})`);
  }
  for (const topology of ["own", "shared"] as const) {
    await deferredToolsComeAndGo(topology);
    console.log(`✅ deferredToolsComeAndGo (${topology})`);
  }
  for (const test of [unloadedToolGoesAway, deferredTakenAwayOnPurpose, stillConnecting, takenAwayOnPurpose, definitionsChange, frameworkTemplateChanges]) {
    await test();
    console.log(`✅ ${test.name}`);
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
