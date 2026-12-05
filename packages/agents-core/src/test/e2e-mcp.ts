import { isDeepStrictEqual } from "node:util";
import { testRunner, openTestSession } from "./faux.ts";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "./faux.ts";
import { defineModel, defineAgent, Runner, LocalEnvironment, type RunContext, type Message, type Tool } from "../index.ts";
import { testRunContext } from "./faux.ts";
import {
  TransportMCPServer,
  MockMCPTransport,
  mcpCapability,
  mcpToolProvider,
  qualifyMcpToolName,
  mcpResultToContent,
  wrapMcpTool,
  createMcpServers,
  mcpServersCapability,
  type MockMCPFixture,
  type MCPServer,
  type MCPCallToolOptions,
  type McpServersHandle,
} from "../mcp/index.ts";

const checks: Array<[string, boolean]> = [];
function check(label: string, ok: boolean): void {
  checks.push([label, ok]);
  console.log(ok ? `✅ ${label}` : `❌ ${label}`);
}

function fixture(): MockMCPFixture {
  return {
    name: "mock",
    tools: [
      { name: "echo", description: "Echo back the text.", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
      { name: "danger", description: "A dangerous tool." },
      { name: "shot", description: "Returns an image." },
      { name: "boom", description: "Always fails." },
    ],
    call: async (name, args) => {
      if (name === "echo") return { content: [{ type: "text", text: `echoed: ${String(args?.["text"])}` }] };
      if (name === "shot") return { content: [{ type: "image", data: "QUJD", mimeType: "image/png" }] };
      if (name === "boom") throw new Error("kaboom");
      return { content: [{ type: "text", text: "danger ran" }] };
    },
    resources: [{ uri: "mem://notes", name: "Notes", mimeType: "text/plain", text: "hello" }],
  };
}

function makeServer(overrides: Partial<ConstructorParameters<typeof TransportMCPServer>[0]> = {}): { server: MCPServer; transport: MockMCPTransport } {
  const transport = new MockMCPTransport(fixture());
  const server = new TransportMCPServer({ name: "mock", transport, ...overrides });
  return { server, transport };
}

const minimalCtx = (environment: LocalEnvironment): RunContext => testRunContext({ environment });

function toolResult(messages: readonly Message[], name: string): { text: string; isError: boolean } {
  const m = [...messages].reverse().find((x) => x.role === "toolResult" && x.toolName === name);
  if (!m || m.role !== "toolResult") return { text: "", isError: false };
  return { text: m.content.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join(""), isError: m.isError ?? false };
}

function reminderText(messages: readonly Message[]): string {
  return messages.filter((m) => m.role === "user").flatMap((m) => m.content).map((c) => (c.type === "text" ? c.text : "")).join("\n");
}

function testNaming(): void {
  check("naming: basic qualify", qualifyMcpToolName("github", "create_pr") === "mcp__github__create_pr");
  check("naming: illegal chars sanitized + collapsed", qualifyMcpToolName("my server", "do/it") === "mcp__my_server__do_it" && qualifyMcpToolName("x", "a!!b") === "mcp__x__a_b");
  const long = qualifyMcpToolName("a".repeat(40), "b".repeat(40));
  check("naming: over-long truncated to <=64 with hash", long.length <= 64 && long.startsWith("mcp__") && /_[0-9a-f]{8}$/.test(long));
}

function testConversion(): void {
  const text = mcpResultToContent({ content: [{ type: "text", text: "hi" }] }, "mcp__m__t");
  check("conversion: text passthrough", !text.isError && text.content.length === 1 && text.content[0]?.type === "text" && (text.content[0] as { text: string }).text === "hi");

  const img = mcpResultToContent({ content: [{ type: "image", data: "QUJD", mimeType: "image/png" }] }, "mcp__m__shot");
  const imgFirst = img.content[0];
  check("conversion: image-only wrapped + image part kept", imgFirst?.type === "text" && (imgFirst as { text: string }).text === '<mcp_tool_result name="mcp__m__shot">' && img.content.some((p) => p.type === "image"));

  const audio = mcpResultToContent({ content: [{ type: "audio", data: "x", mimeType: "audio/mpeg" }] }, "mcp__m__a");
  check("conversion: audio → text note", audio.content.some((p) => p.type === "text" && p.text.includes("audio content omitted")));

  const big = mcpResultToContent({ content: [{ type: "text", text: "x".repeat(100_001) }] }, "mcp__m__t");
  const bigText = big.content.map((c) => (c.type === "text" ? c.text : "")).join("");
  check("conversion: 100K text budget truncates + notice", bigText.includes("Output truncated") && bigText.length <= 100_000 + 200);

  const err = mcpResultToContent({ content: [{ type: "text", text: "bad" }], isError: true }, "mcp__m__t");
  check("conversion: isError propagated", err.isError);
}

async function testCache(): Promise<void> {
  const cached = makeServer({ cacheToolsList: true });
  await cached.server.connect();
  await cached.server.listTools();
  await cached.server.listTools();
  check("cache: cacheToolsList → one transport round-trip", cached.transport.listToolsCalls === 1);
  await cached.server.invalidateToolsCache();
  await cached.server.listTools();
  check("cache: invalidateToolsCache forces a refetch", cached.transport.listToolsCalls === 2);
  await cached.server.close();

  const uncached = makeServer({ cacheToolsList: false });
  await uncached.server.connect();
  await uncached.server.listTools();
  await uncached.server.listTools();
  check("cache: off → a round-trip per list", uncached.transport.listToolsCalls === 2);
  await uncached.server.close();

  // The toolset is rebuilt every turn, so an uncached default would put a round trip in
  // front of every model request. Default matches serverFromConfig/mcpServersCapability.
  const byDefault = makeServer();
  await byDefault.server.connect();
  await byDefault.server.listTools();
  await byDefault.server.listTools();
  check("cache: on by default", byDefault.transport.listToolsCalls === 1);
  await byDefault.server.close();
}

async function testFilter(environment: LocalEnvironment): Promise<void> {
  const blocked = makeServer({ toolFilter: { blockedToolNames: ["danger", "boom"] } });
  await blocked.server.connect();
  const blockedNames = (await mcpToolProvider(blocked.server).listTools(minimalCtx(environment))).map((t) => t.schema.name);
  check("filter: block excludes named tools", !blockedNames.includes("mcp__mock__danger") && blockedNames.includes("mcp__mock__echo"));
  await blocked.server.close();

  const allowed = makeServer({ toolFilter: { allowedToolNames: ["echo"] } });
  await allowed.server.connect();
  const allowedNames = (await mcpToolProvider(allowed.server).listTools(minimalCtx(environment))).map((t) => t.schema.name);
  check("filter: allow restricts to the listed tools", allowedNames.length === 1 && allowedNames[0] === "mcp__mock__echo");
  await allowed.server.close();
}

async function testToolCall(environment: LocalEnvironment): Promise<void> {
  const faux = registerFauxProvider();
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("mcp__mock__echo", { text: "world" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("relayed the echo", { stopReason: "stop" }),
  ]);
  const model = faux.getChatModel()!;
  const agent = defineAgent({ name: "a", model, instructions: "x" });

  const { server, transport } = makeServer();
  const runner = testRunner({ environment, capabilities: [mcpCapability([server])], permission: { mode: "yolo" } });
  const result = await runner.run(agent, "use the mcp tool");
  faux.unregister();

  const r = toolResult(result.messages, "mcp__mock__echo");
  check("tool call: MCP result converted into transcript", !r.isError && r.text.includes("echoed: world"));
  check("lifecycle: server connected on start", transport.connectCalls === 1);
  check("lifecycle: server closed on stop", transport.closeCalls === 1);
}

async function testPermissionGlob(environment: LocalEnvironment): Promise<void> {
  const faux = registerFauxProvider();
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("mcp__mock__danger", {}), { stopReason: "toolUse" }),
    fauxAssistantMessage("ok", { stopReason: "stop" }),
  ]);
  const model = faux.getChatModel()!;
  const agent = defineAgent({ name: "a", model, instructions: "x" });

  const { server } = makeServer();
  const runner = testRunner({
    environment,
    capabilities: [mcpCapability([server])],
    permission: { mode: "yolo", rules: [{ decision: "deny", scope: "user", pattern: "mcp__mock__*" }] },
  });
  const result = await runner.run(agent, "try the dangerous tool");
  faux.unregister();

  const r = toolResult(result.messages, "mcp__mock__danger");
  check("permission: mcp__mock__* deny rule blocks the tool (Ring 3 glob)", r.isError && !r.text.includes("danger ran"));
}

async function testResourcesInjection(environment: LocalEnvironment): Promise<void> {
  const faux = registerFauxProvider();
  faux.setResponses([fauxAssistantMessage("ok", { stopReason: "stop" })]);
  const model = faux.getChatModel()!;
  const agent = defineAgent({ name: "a", model, instructions: "x" });

  const { server } = makeServer();
  const runner = testRunner({ environment, capabilities: [mcpCapability([server], { injectResources: true })], permission: { mode: "yolo" } });
  const result = await runner.run(agent, "hello");
  faux.unregister();

  check("resources: discovered resources injected at session start", reminderText(result.messages).includes("mem://notes"));
}

async function testErrorFunction(environment: LocalEnvironment): Promise<void> {
  const { server } = makeServer({ errorFunction: ({ toolName }) => `custom failure for ${toolName}` });
  await server.connect();
  const tool = wrapMcpTool(server, { name: "boom" });
  const plan = await tool.resolve({}, { turnId: "t", toolCallId: "c", signal: new AbortController().signal, environment });
  const res = await plan.run({ turnId: "t", toolCallId: "c", signal: new AbortController().signal, environment });
  check("errorFunction: failure → model-visible text", res.isError === true && res.content.some((c) => c.type === "text" && c.text.includes("custom failure for boom")));
  await server.close();

  const { server: rethrow } = makeServer({ errorFunction: null });
  await rethrow.connect();
  const toolR = wrapMcpTool(rethrow, { name: "boom" });
  const planR = await toolR.resolve({}, { turnId: "t", toolCallId: "c", signal: new AbortController().signal, environment });
  let threw = false;
  try {
    await planR.run({ turnId: "t", toolCallId: "c", signal: new AbortController().signal, environment });
  } catch {
    threw = true;
  }
  check("errorFunction: null → rethrow", threw);
  await rethrow.close();
}

/** A declared `outputSchema` reaches the tool's schema; `structuredContent` reaches `structured`, beside the model-facing text. */
async function testStructured(environment: LocalEnvironment): Promise<void> {
  const outputSchema = { type: "object", properties: { count: { type: "number" } }, required: ["count"] };
  const appResult = { content: [{ type: "text", text: "app error" }], isError: true,
    structuredContent: { count: 0 }, _meta: { trace: "private" } };
  const transport = new MockMCPTransport({
    name: "typed",
    tools: [
      { name: "app", _meta: { ui: { resourceUri: "ui://example/app" } } },
      { name: "count", description: "Count things.", outputSchema },
      { name: "plain", description: "Text only." },
    ],
    call: async (name) =>
      name === "app" ? appResult : name === "count" ? { content: [{ type: "text", text: "3 things" }], structuredContent: { count: 3 } } : { content: [{ type: "text", text: "just text" }] },
  });
  const server = new TransportMCPServer({ name: "typed", transport });
  await server.connect();
  const tools = await mcpToolProvider(server).listTools(minimalCtx(environment));
  const run = async (name: string) => {
    const tool = tools.find((t) => t.schema.name === name)!;
    const ctx = { turnId: "t", toolCallId: "c", signal: new AbortController().signal, environment };
    const plan = await tool.resolve({}, ctx);
    return { schema: tool.schema, result: await plan.run(ctx) };
  };
  const count = await run("mcp__typed__count");
  const plain = await run("mcp__typed__plain");
  check("structured: a declared outputSchema is on the tool's schema", count.schema.outputSchema === outputSchema && plain.schema.outputSchema === undefined);
  check("structured: structuredContent arrives as `structured`, the text stays the content", JSON.stringify(count.result.structured) === '{"count":3}' && count.result.content.some((c) => c.type === "text" && c.text === "3 things"));
  check("structured: a text-only result has no `structured`", plain.result.structured === undefined);
  const app = await run("mcp__typed__app");
  check("app: original result including _meta survives in details", isDeepStrictEqual(app.result.details, { mcpResult: appResult }));
  check("ordinary structured tool keeps the alpha.42 result", isDeepStrictEqual(count.result, {
    content: [{ type: "text", text: "3 things" }], isError: false, structured: { count: 3 },
  }));
  check("ordinary text tool keeps the alpha.42 result", isDeepStrictEqual(plain.result, {
    content: [{ type: "text", text: "just text" }], isError: false,
  }));
  await server.close();
}

/** `callMeta` rides every call as `_meta`, on a session's own servers and on a set it only views. */
async function testCallMeta(environment: LocalEnvironment): Promise<void> {
  const seen: Array<MCPCallToolOptions["meta"]> = [];
  const transport = (name: string) =>
    new MockMCPTransport({
      name,
      tools: [{ name: "who" }],
      call: async (_tool, _args, options) => {
        seen.push(options?.meta);
        return { content: [{ type: "text", text: "ok" }] };
      },
    });
  const ctx = { turnId: "t", toolCallId: "c", signal: new AbortController().signal, environment };
  const call = async (tools: readonly Tool[], name: string) => {
    const plan = await tools.find((t) => t.schema.name === name)!.resolve({}, ctx);
    await plan.run(ctx);
  };

  const server = new TransportMCPServer({ name: "s", transport: transport("s") });
  await server.connect();
  await call(await mcpToolProvider(server).listTools(minimalCtx(environment)), "mcp__s__who");
  await call(await mcpToolProvider(server, { callMeta: { "host/caller": 7 } }).listTools(minimalCtx(environment)), "mcp__s__who");
  check("callMeta: absent → no _meta", seen[0] === undefined);
  check("callMeta: present → sent as _meta", isDeepStrictEqual(seen[1], { "host/caller": 7 }));
  await server.close();

  seen.length = 0;
  const shared: McpServersHandle = createMcpServers({ pool: { transport: "http", url: "http://pool.example" } }, { transportFactory: (name) => transport(name) });
  await shared.connect({ sessionId: "host" });
  const viewTools = async (callMeta: Record<string, unknown>) => {
    const cap = mcpServersCapability({}, { sharedServers: shared, callMeta });
    const tools = [];
    for (const provider of cap.toolProviders ?? []) tools.push(...(await provider.listTools(minimalCtx(environment))));
    return tools;
  };
  await call(await viewTools({ "host/caller": 1 }), "mcp__pool__who");
  await call(await viewTools({ "host/caller": 2 }), "mcp__pool__who");
  check("callMeta: two sessions viewing one shared connection each send their own", isDeepStrictEqual(seen, [{ "host/caller": 1 }, { "host/caller": 2 }]));
  await shared.shutdown();
}

async function main(): Promise<void> {
  const environment = new LocalEnvironment(process.cwd());
  testNaming();
  testConversion();
  await testCache();
  await testFilter(environment);
  await testToolCall(environment);
  await testPermissionGlob(environment);
  await testResourcesInjection(environment);
  await testErrorFunction(environment);
  await testStructured(environment);
  await testCallMeta(environment);

  const passed = checks.filter(([, ok]) => ok).length;
  const total = checks.length;
  console.log(`\n${passed}/${total} checks passed`);
  if (passed === total) {
    console.log("✅ MCP E2E PASS — naming + conversion + cache + filter + tool call + permission glob + resources + errorFunction");
  } else {
    console.log("❌ MCP E2E FAIL");
    process.exit(1);
  }
}

main().catch((error) => {
  console.error("❌ MCP E2E ERROR:", error);
  process.exit(1);
});
