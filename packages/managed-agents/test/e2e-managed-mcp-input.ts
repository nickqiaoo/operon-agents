import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { createServerHarness } from "operon-agents";
import { MemorySessionRepository } from "operon-agents/advanced";
import { MemoryManagedSessionStore, MemorySessionWork, SessionService, SessionWorker } from "../src/server/index.ts";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "./faux.ts";

// The remote peer retains the request across HTTP connections and worker restarts.
const complete = { resultType: "complete", _meta: { "io.modelcontextprotocol/serverInfo": { name: "fixture", version: "1" } } };
const now = new Date().toISOString();
const task = { taskId: "remote-id", createdAt: now, lastUpdatedAt: now, ttlMs: null, pollIntervalMs: 500 };
const schema = { type: "object", properties: {} };
const inputRequests = { confirm: { method: "elicitation/create", params: { message: "Continue?", requestedSchema: schema } } };
let replies = 0;
let calls = 0;
const server = createServer(async (req, res) => {
  if (req.method !== "POST") { res.writeHead(405).end(); return; }
  let body = "";
  for await (const chunk of req) body += chunk;
  const { id, method, params } = JSON.parse(body);
  let result: unknown;
  switch (method) {
    case "server/discover":
      result = { ...complete, ttlMs: 60000, cacheScope: "private", supportedVersions: ["2026-07-28"], capabilities: {
        tools: {}, extensions: { "io.modelcontextprotocol/tasks": {} },
      } };
      break;
    case "tools/list":
      result = { ...complete, ttlMs: 60000, cacheScope: "private", tools: [{ name: "run", inputSchema: schema }] };
      break;
    case "tools/call":
      calls++;
      result = { ...task, resultType: "task", status: "working" };
      break;
    case "tasks/get":
      result = { ...complete, ...task, ...(replies
        ? { status: "completed", result: { content: [{ type: "text", text: "finished" }] } }
        : { status: "input_required", inputRequests }) };
      break;
    case "tasks/update":
      assert.equal(params.taskId, task.taskId);
      assert.equal(params.inputResponses.confirm.action, "accept");
      replies++;
      result = complete;
      break;
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id, ...(result ? { result } : { error: { code: -32601, message: method } }) }));
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert(address && typeof address !== "string");
const url = "http://127.0.0.1:" + address.port + "/mcp";
const faux = registerFauxProvider();
const sessionRepository = new MemorySessionRepository();
const metadataStore = new MemoryManagedSessionStore();
const work = new MemorySessionWork();
const client = new SessionService({ metadataStore, work }).asUser("tenant");
const failures: unknown[] = [];
async function start() {
  const harness = await createServerHarness({
    ...faux.harnessModel(), infrastructure: () => ({ sessionRepository }),
    config: { defaults: { ...faux.harnessModel().config.defaults, permission: { mode: "yolo" } } },
    resolveBindings: () => ({ mcpRuntime: { autoBackgroundMs: 50 } }),
  });
  const worker = new SessionWorker({
    harness, metadataStore, work, concurrency: 1, claimIntervalMs: 10, inputPollIntervalMs: 15,
    environments: { resolve: () => ({ workDir: "/" }) },
    agents: { resolve: () => ({ config: { mcp: { servers: { peer: { transport: "http", url } } } } }) },
    onError(error) { failures.push(error); },
  });
  worker.start();
  return worker;
}
const say = (text: string) => fauxAssistantMessage(text, { stopReason: "stop" });
const create = () => client.create({ agent: "default", environment_id: "default",
  initial_events: [{ type: "user.message", content: [{ type: "text", text: "test" }] }] });
const events = async (id: string) => (await client.listEvents(id, { limit: 100 })).data;
async function until(id: string, check: (data: Awaited<ReturnType<typeof events>>) => boolean) {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (failures.length) throw failures[0];
    const data = await events(id);
    if (check(data) && !await work.peek(id)) return data;
    await sleep(15);
  }
  assert.fail(JSON.stringify(await events(id)));
}
let worker = await start();
try {
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("mcp__peer__run", {}), { stopReason: "toolUse" }),
    say("started"), say("free slot"), say("received result"),
  ]);
  const { id } = await create();
  const history = await until(id, data => data.some(e => e.type === "session.status_idle" && e.stop_reason.type === "requires_action"));
  const firstIdle = history.find(e => e.type === "session.status_idle");
  assert.equal(firstIdle?.stop_reason.type, "requires_action");
  const request = history.find(e => e.type === "agent.custom_tool_use");
  assert(request);
  assert.equal((request.input as { taskId: string }).taskId, task.taskId);
  const second = await create();
  await until(second.id, data => data.some(e => e.type === "agent.message" && e.content[0]?.text === "free slot"));
  await worker.stop();
  worker = await start();
  await client.sendEvents(id, { events: [{
    type: "user.custom_tool_result", custom_tool_use_id: request.id,
    content: [{ type: "text", text: JSON.stringify({ action: "accept", content: {} }) }],
  }] });
  await until(id, data => data.some(e => e.type === "agent.message" && e.content[0]?.text === "received result"));
  assert.equal(calls, 1);
  assert.equal(replies, 1);
  assert.equal((await work.pending(id)).length, 0);
  console.log("PASS managed MCP input releases the worker and resumes on another worker");
} finally {
  await worker.stop();
  server.closeAllConnections();
  server.close();
  faux.unregister();
}
