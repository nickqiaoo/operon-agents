import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { createServerHarness } from "operon-agents";
import { MemorySessionRepository, ToolAccesses, type ToolSchema } from "operon-agents-core";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "../../managed-agents/test/faux.ts";
import { SessionService } from "../../managed-agents/src/server/session-service.ts";
import { SessionWorker } from "../../managed-agents/src/server/session-worker.ts";
import { MemoryManagedSessionStore } from "../../managed-agents/src/server/metadata.ts";
import { MemorySessionWork } from "../../managed-agents/src/server/work-memory.ts";
import { codeMode } from "../src/index.ts";

// Exercise the real MCP transport without an external gateway or a local workspace.
const writes: string[] = [];
let maxLength = 40;
let lookupDescription = "Read an item";
const http = createServer(async (req, res) => {
  if (req.method !== "POST") { res.writeHead(405).end(); return; }
  let body = "";
  for await (const bytes of req) body += bytes;
  const { id, method, params } = JSON.parse(body);
  const result = (() => {
    switch (method) {
      case "server/discover": return { ttlMs: 5000, cacheScope: "private", supportedVersions: ["2026-07-28"], capabilities: { tools: {} } };
      case "tools/list": return { ttlMs: 5000, cacheScope: "private", tools: [{
        name: "publish", inputSchema: { type: "object", properties: { text: { type: "string", maxLength } }, required: ["text"] },
      }] };
      case "tools/call":
        writes.push(params.arguments.text);
        return { content: [{ type: "text", text: "published" }] };
      default: throw new Error("Unexpected " + method);
    }
  })();
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
    jsonrpc: "2.0", id, result: { resultType: "complete", _meta: { "io.modelcontextprotocol/serverInfo": { name: "peer", version: "1" } }, ...result },
  }));
});
http.listen(0, "127.0.0.1");
await once(http, "listening");
const address = http.address();
assert(address && typeof address !== "string");
const url = "http://127.0.0.1:" + address.port + "/mcp";

const repository = new MemorySessionRepository();
const metadataStore = new MemoryManagedSessionStore();
const work = new MemorySessionWork();
const service = new SessionService({ metadataStore, work });
const alice = service.asUser("alice");
const session = await alice.create({ agent: "default", environment_id: "default" });
const faux = registerFauxProvider();
const errors: unknown[] = [];
const offered: ToolSchema[] = [];
const mode = codeMode();
let reads = 0, active = 0, peak = 0, detachable = 0;
async function startWorker() {
  const harness = await createServerHarness({
    ...faux.harnessModel(),
    infrastructure: () => ({ sessionRepository: repository }),
    config: { defaults: { ...faux.harnessModel().config.defaults, permission: {
      mode: "manual", rules: [{ decision: "allow", scope: "project", pattern: "Lookup" }],
    } } },
    extensions: [mode, {
      id: "probe",
      session(api) {
        api.registerTool({
          schema: { name: "Lookup", description: lookupDescription, parameters: { type: "object", properties: {} } },
          resolve: () => ({
            approvalRule: "Lookup", accesses: ToolAccesses.none(),
            async run() {
              reads++;
              peak = Math.max(peak, ++active);
              await sleep(30);
              active--;
              return { content: [{ type: "text", text: "item" }] };
            },
          }),
        });
        api.on("model.request", event => {
          const schema = event.request.tools?.find(t => t.name === "RunCode");
          if (schema) offered.push(schema);
        });
        api.onEvent(event => { if (event.type === "tool.detachable" && event.toolName === "RunCode") detachable++; });
      },
    }],
  });
  const worker = new SessionWorker({
    harness, repository, metadataStore, work, concurrency: 1,
    environments: { resolve: () => ({ workDir: "/" }) },
    agents: { resolve: () => ({ config: { mcp: { servers: { peer: { transport: "http", url } } } } }) },
    claimIntervalMs: 10, inputPollIntervalMs: 15, renewIntervalMs: 100,
    onError(error) { errors.push(error); },
  });
  worker.start();
  return worker;
}

async function waitForIdle(count: number) {
  for (let i = 0; i < 250; i++) {
    if (errors.length) throw errors[0];
    const { data } = await alice.listEvents(session.id, { limit: 200 });
    if (data.filter(e => e.type === "session.status_idle").length >= count && !await work.peek(session.id)) return data;
    await sleep(20);
  }
  assert.fail(JSON.stringify((await alice.listEvents(session.id)).data.slice(-6)));
}

const go = () => alice.sendEvents(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "go" }] }] });
const done = () => fauxAssistantMessage("done", { stopReason: "stop" });
let worker: SessionWorker | undefined;
try {
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("RunCode", {
      code: `const rows = await Promise.all([tools.Lookup({}), tools.Lookup({})]);
        const ok = await tools.mcp__peer__publish({text: rows.join(",")});
        try { await tools.mcp__peer__publish({text: "skip"}) } catch (e) { return [ok, e.message] }`,
      description: "Publish results",
    }), { stopReason: "toolUse" }),
    done(),
  ]);
  worker = await startWorker();
  await go();
  const paused = await waitForIdle(1);
  assert(offered.length, JSON.stringify(paused));
  assert.match(offered[0]!.description, /mcp__peer__publish/);
  assert.doesNotMatch(offered[0]!.description, /run_in_background/);
  assert(!Object.hasOwn(offered[0]!.parameters.properties as object, "run_in_background"));
  assert.equal(peak, 2);
  assert.deepEqual(writes, []);
  const ask = paused.find(e => e.type === "agent.tool_use" && e.evaluated_permission === "ask");
  assert(ask?.type === "agent.tool_use" && ask.name === "mcp__peer__publish", JSON.stringify(paused));
  assert.equal((ask.input as { sequence: number }).sequence, 3);
  assert(paused.some(e => e.type === "session.status_idle" && e.stop_reason.type === "requires_action" && e.stop_reason.event_ids.includes(ask.id)));
  const allow = { type: "user.tool_confirmation" as const, tool_use_id: ask.id, result: "allow" as const };
  await assert.rejects(service.asUser("bob").sendEvents(session.id, { events: [allow] }));
  await worker.stop();
  worker = await startWorker();
  await alice.sendEvents(session.id, { events: [allow] });
  const again = await waitForIdle(2);
  assert.deepEqual(writes, ["item,item"], JSON.stringify(again.slice(-5)));
  const next = again.find(e => e.type === "agent.tool_use" && e.evaluated_permission === "ask" && e.id !== ask.id);
  assert(next?.type === "agent.tool_use" && next.name === ask.name);
  // A stale confirmation and a text answer cannot grant the second request.
  await alice.sendEvents(session.id, { events: [
    allow, { type: "user.custom_tool_result", custom_tool_use_id: next.id, content: [{ type: "text", text: "approved" }] },
    { type: "user.tool_confirmation", tool_use_id: next.id, result: "deny", deny_message: "skip second" },
  ] });
  const complete = await waitForIdle(3);
  assert.equal(reads, 2);
  assert.deepEqual(writes, ["item,item"]);
  const uses = complete.filter(e => e.type === "agent.tool_use");
  assert.equal(uses.length, 5);
  for (const use of uses) {
    const results = complete.filter(e => e.type === "agent.tool_result" && e.tool_use_id === use.id);
    assert.equal(results.length, 1, JSON.stringify(complete));
    if (use.name === "RunCode") assert.match(JSON.stringify(results), /published.*skip second/);
  }

  faux.setResponses([fauxAssistantMessage(fauxToolCall("RunCode", {
    code: "return await tools.Lookup({})", description: "Stale call", run_in_background: true,
  }), { stopReason: "toolUse" }), done()]);
  await go();
  const last = await waitForIdle(4);
  assert(last.some(e => e.type === "agent.tool_result" && e.is_error && JSON.stringify(e.content).includes("run_in_background")));
  assert.equal(reads, 2);

  // The same program and sequence number must not authorize a changed argument or MCP contract.
  for (const change of ["input", "contract"]) {
    const before = (await alice.listEvents(session.id, { limit: 200 })).data;
    const idles = before.filter(e => e.type === "session.status_idle").length;
    faux.setResponses([fauxAssistantMessage(fauxToolCall("RunCode", {
      code: 'return await tools.mcp__peer__publish({text: ALL_TOOLS.find(t => t.name === "Lookup").description})',
      description: "Publish current label",
    }), { stopReason: "toolUse" }), done()]);
    await go();
    const waiting = await waitForIdle(idles + 1);
    const confirmation = waiting.slice(before.length).find(e => e.type === "agent.tool_use" && e.evaluated_permission === "ask");
    assert(confirmation);
    await worker.stop();
    if (change === "input") lookupDescription = "Different label";
    else maxLength = 80;
    worker = await startWorker();
    await alice.sendEvents(session.id, { events: [{ ...allow, tool_use_id: confirmation.id }] });
    const after = (await waitForIdle(idles + 2)).slice(waiting.length);
    assert(after.some(e => e.type === "agent.tool_result" && e.is_error && JSON.stringify(e.content).includes("changed after")), JSON.stringify({ change, writes, after }));
    assert.deepEqual(writes, ["item,item"]);
  }
  assert.equal(detachable, 0);
  assert.deepEqual(errors, []);
  console.log("PASS managed foreground Code Mode, parallel reads, MCP approvals across workers, stale inputs and task restrictions");
} finally {
  await worker?.stop();
  faux.unregister();
  http.close();
}
