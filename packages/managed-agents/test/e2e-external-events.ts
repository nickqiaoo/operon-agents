import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { createServerHarness } from "operon-agents";
import { agentEventFromRecord } from "operon-agents/advanced";
import { MemorySessionRepository } from "operon-agents-core";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "./faux.ts";
import { SessionService } from "../src/server/session-service.ts";
import { SessionWorker } from "../src/server/session-worker.ts";
import { MemoryManagedSessionStore } from "../src/server/metadata.ts";
import { MemorySessionWork } from "../src/server/work-memory.ts";

// The worker talks to an ordinary MCP HTTP peer. The host handles external notifications.
let completed = false;
let calls = 0, polls = 0;
const now = new Date().toISOString();
const task = { taskId: "remote", pollIntervalMs: 30000, createdAt: now, lastUpdatedAt: now, ttlMs: null };
const http = createServer(async (req, res) => {
  if (req.method !== "POST") { res.writeHead(405).end(); return; }
  let body = "";
  for await (const bytes of req) body += bytes;
  const { id, method } = JSON.parse(body);
  const cache = { ttlMs: 5000, cacheScope: "private" };
  const schema = { type: "object", properties: {} };
  const result = (() => {
    switch (method) {
      case "server/discover": return { ...cache, supportedVersions: ["2026-07-28"],
        capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/tasks": {} } } };
      case "tools/list": return { ...cache, tools: [{ name: "start", inputSchema: schema }] };
      case "tools/call": calls++; return { ...task, resultType: "task", status: "working" };
      case "tasks/get": polls++; return !completed ? { ...task, status: "working" } : { ...task, status: "completed", result: { content: [{ type: "text", text: "done" }] } };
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
const faux = registerFauxProvider();
const repository = new MemorySessionRepository();
const work = new MemorySessionWork();
const metadataStore = new MemoryManagedSessionStore();
const service = new SessionService({ metadataStore, work });
const alice = service.asUser("alice");
const session = await alice.create({ agent: "default", environment_id: "default" });
const harness = await createServerHarness({
  infrastructure: () => ({ sessionRepository: repository }),
  ...faux.harnessModel(),
  config: { defaults: { ...faux.harnessModel().config.defaults, permission: { mode: "yolo" } } },
});
const errors: unknown[] = [];
const worker = new SessionWorker({
  harness, metadataStore, work, environments: { resolve: () => ({ workDir: "/" }) },
  agents: { resolve: () => ({
    config: { mcp: { servers: { peer: { transport: "http", url } } } },
    bindings: { mcpRuntime: { keepSessionAliveForTasks: false } },
  }) },
  claimIntervalMs: 20, inputPollIntervalMs: 20, renewIntervalMs: 50,
  onError(error) { errors.push(error); },
});
async function waitForReply(text: string) {
  for (let i = 0; i < 300; i++) {
    if (errors.length) throw errors[0];
    const log = await alice.listEvents(session.id, { limit: 200 });
    if (log.data.some(e => e.type === "agent.message" && e.content.some(block => block.text === text))
        && !await work.peek(session.id)) return;
    await sleep(20);
  }
  assert.fail(JSON.stringify((await alice.listEvents(session.id)).data.slice(-6)));
}
try {
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("mcp__peer__start", {}), { stopReason: "toolUse" }),
    ...["started", "event received", "task completed"].map(text => fauxAssistantMessage(text, { stopReason: "stop" })),
  ]);
  worker.start();
  await alice.sendEvents(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "start" }] }] });
  await waitForReply("started");
  assert.equal(polls, 1);
  const event = { type: "external.message" as const, source: "ci", event_id: "1", text: "Build succeeded" };
  await assert.rejects(service.deliverExternal(session.id, event));
  await assert.rejects(service.asUser("bob").deliverExternal(session.id, event));
  await assert.rejects(alice.deliverExternal(session.id, { ...event, source: " " }));
  await assert.rejects(alice.deliverExternal(session.id, { ...event, text: "x".repeat(256 * 1024) }));
  await assert.rejects(alice.sendEvents(session.id, { events: [event as never] }));
  const first = await alice.deliverExternal(session.id, event);
  assert.equal(first, await alice.deliverExternal(session.id, event));
  await waitForReply("event received");
  const messages = (await alice.listEvents(session.id)).data.filter(item => item.id === first);
  assert.equal(messages.length, 1);
  assert(messages[0]!.processed_at);
  assert.equal(polls, 2);
  const handle = await repository.open(session.id, { userId: "alice" });
  assert(handle);
  const page = await handle.store.readRecordPage({ limit: 200, address: "main" });
  const delivered = page.data.map(row => agentEventFromRecord(row.record, session.id)).filter(item =>
    item?.type === "message.appended" && item.origin && "steerId" in item.origin && item.origin.steerId === first);
  assert.equal(delivered.length, 1);
  const appended = delivered[0]!;
  assert(appended.type === "message.appended" && appended.origin?.kind === "extension");
  await handle.store.close?.();

  // A status-only notification while the job is still working does not start a turn.
  const pending = { type: "external.wake" as const, source: "ci", event_id: "still-working" };
  await alice.deliverExternal(session.id, pending);
  for (let i = 0; i < 300 && (await work.peek(session.id) || (await work.pending(session.id)).length); i++) await sleep(20);
  assert.equal((await work.pending(session.id)).length, 0);
  assert.equal(polls, 3);
  assert.equal((await alice.listEvents(session.id)).data.filter(item => item.type === "agent.message").length, 2);

  await alice.sendEvents(session.id, { events: [{ type: "user.interrupt" }] });
  for (let i = 0; i < 300 && (await work.peek(session.id) || (await work.pending(session.id)).length); i++) await sleep(20);
  assert.equal((await work.pending(session.id)).length, 0);
  const beforeCompletion = polls;
  completed = true;
  const wake = { type: "external.wake" as const, source: "ci", event_id: "1" };
  await assert.rejects(alice.sendEvents(session.id, { events: [wake as never] }));
  const notified = await alice.deliverExternal(session.id, wake);
  assert.notEqual(notified, first);
  for (let i = 0; i < 300 && (await work.peek(session.id) || (await work.pending(session.id)).length); i++) await sleep(20);
  assert.equal((await work.pending(session.id)).length, 0);
  assert.equal(polls, beforeCompletion + 1);
  assert.equal((await alice.listEvents(session.id)).data.filter(e => e.type === "agent.message").length, 2);
  await alice.sendEvents(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "continue" }] }] });
  await waitForReply("task completed");
  const journal = (await repository.open(session.id))!.store;
  const records = (await journal.readRecordPage({ limit: 500 })).data;
  assert.equal(records.filter(({ record }) => record.type === "context.append_message" &&
    record.origin?.kind === "background_task").length, 1);
  assert.equal(calls, 1);
  assert.deepEqual(errors, []);
  assert.equal((await work.pending(session.id)).length, 0);
  console.log("✓ Managed external messages, silent wake, user ID checks, dedup and MCP session release");
} finally {
  await worker.stop();
  faux.unregister();
  http.close();
  http.closeAllConnections();
}
