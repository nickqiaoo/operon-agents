import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { MemoryStore } from "../store/log-store.ts";
import { BackgroundManager } from "../capabilities/background/manager.ts";
import { StoreBackgroundTaskPersistence } from "../capabilities/background/persist.ts";
import { McpSessionRuntime, type McpRuntimeOptions } from "../mcp/session-service.ts";
import { executeMcpTool } from "../mcp/execution.ts";
import { testToolCall } from "../testing.ts";
import { NullEnvironment } from "../tool/environment-null.ts";
import { ToolSuspendSignal } from "../conversation/interruption.ts";
import type { McpClient, McpEventOccurrence, McpSubscription } from "../mcp/client.ts";
import type { MCPServer } from "../mcp/server.ts";
import type { ToolRunContext } from "../tool/types.ts";
import type { SessionContext } from "../capabilities/capability.ts";

async function until(check: () => boolean) {
  for (let i = 0; i < 300; i++) { if (check()) return; await sleep(10); }
  assert.fail("Timed out waiting for lifecycle transition");
}
const store = new MemoryStore();
const notices: { text: string; origin: any; id?: string }[] = [];
const request = { confirm: { method: "elicitation/create", params: { message: "OK?" } } };
const response = { confirm: { action: "accept", content: {} } };
const result = { content: [{ type: "text" as const, text: "finished" }], structuredContent: { code: 42 } };
let cancelled = 0, started = 0, queried = 0, answered = 0, closed = 0;
let needInput = true, working = false;
const occurrence: McpEventOccurrence = { name: "build", timestamp: new Date().toISOString(), data: { test: 1 }, eventId: "one", cursor: "c1" };
const client: McpClient = {
  name: "peer", protocolVersion: "2026-07-28", capabilities: {},
  tools: {
    list: async () => [],
    call: async (name, args, opts) => {
      if (name === "form") {
        if (!opts?.inputResponses) return { type: "input_required", inputRequests: request, requestState: "state" };
        assert.deepEqual(opts.inputResponses, response);
        assert.equal(opts.requestState, "state");
        return { type: "complete", result };
      }
      if (name === "slow") { await sleep(35); return { type: "complete", result }; }
      started++;
      return { type: "task", task: { taskId: "r" + started, status: "working", pollIntervalMs: 10 } };
    },
  },
  tasks: {
    get: async taskId => {
      queried++;
      if (working) return { taskId, status: "working", pollIntervalMs: 30000 };
      return needInput ? { taskId, status: "input_required", inputRequests: request }
        : { taskId, status: "completed", result };
    },
    update: async (_, value) => { assert.deepEqual(value, response); needInput = false; answered++; },
    cancel: async () => { cancelled++; },
  },
  events: {
    list: async () => [{ name: "build", delivery: ["poll"], payloadSchema: {}, inputSchema: { type: "object", additionalProperties: false } }],
    subscribe: async (): Promise<McpSubscription> => {
      const stop = Promise.withResolvers<void>();
      return {
        deliveryMode: "poll", cursor: "c1",
        async *[Symbol.asyncIterator]() { yield occurrence; yield occurrence; await stop.promise; },
        async cancel() { closed++; stop.resolve(); },
      };
    },
  },
};
const server = { name: "peer", clientView: client, fingerprint: "v1" } as MCPServer;
const tool = { toolCallId: "call", address: "main", signal: new AbortController().signal,
  suspend(request: any, state: any) { throw new ToolSuspendSignal(request, state); } } as ToolRunContext;
async function open(options: McpRuntimeOptions = {}, userId = "alice", endpoint = server, maxRunningTasks?: number) {
  const background = new BackgroundManager({ maxRunningTasks });
  const steer = { steer(text: string, origin: any, opts?: any) {
    notices.push({ text, origin, id: opts?.id });
    return { journaled: Promise.resolve() };
  } };
  background.attach({ store, steer, persistence: new StoreBackgroundTaskPersistence(store) } as any);
  await background.loadFromDisk();
  const ctx = { background, sessionId: "s", store, steer, events: { emit() {} } } as unknown as SessionContext;
  const run = new McpSessionRuntime(ctx, {
    current: () => endpoint, list: () => [], listTools: async () => [], reconnect: async () => {}, onStatusChange: () => () => {},
  }, options, userId);
  await run.open();
  return run;
}
const execute = (run: McpSessionRuntime, name = "task", ctx = tool) => {
  const call = testToolCall({ environment: new NullEnvironment(), background: run.background, id: ctx.toolCallId });
  return call.execution.run("mcp", () => executeMcpTool(server, name, {}, {}, { ...call.ctx, ...ctx }, run));
};
const first = await open();
let state;
await assert.rejects(execute(first, "form"), error => {
  assert(error instanceof ToolSuspendSignal);
  state = error.state;
  return true;
});
assert.deepEqual(await execute(first, "form", { ...tool, resumed: { state, answer: response } } as ToolRunContext), result);
await assert.rejects(first.service.events.watch("peer", "build"), /denied/);
await execute(first);
const id = first.background!.list()[0]!.taskId;
await until(() => Boolean(first.service.tasks.pendingInput(id)));
assert(first.background!.holdsSession());
await first.close();
assert.equal(cancelled, 0);
const other = await open({}, "bob");
assert.equal(other.active.size, 0);
await other.close();
const changed = await open({}, "alice", { ...server, fingerprint: "v2" });
assert.equal(changed.active.size, 0);
await changed.close();
const second = await open({ autoBackgroundMs: 5 });
await until(() => Boolean(second.service.tasks.pendingInput(id)));
assert.throws(() => second.service.tasks.respond(id, {}));
second.service.tasks.respond(id, response);
assert.equal((await second.background!.wait(id, 2000))?.status, "completed");
assert.equal(started, 1);
assert.equal(answered, 1);
assert.match((await second.background!.readOutput(id)).content, /42/);
await execute(second, "slow");
const raw = second.background!.list()[0]!.taskId;
assert.equal((await second.background!.wait(raw, 2000))?.status, "completed");
needInput = true;
await execute(second);
const toStop = second.background!.list()[0]!.taskId;
await until(() => Boolean(second.service.tasks.pendingInput(toStop)));
assert.equal((await second.background!.stop(toStop))?.status, "killed");
assert.equal(cancelled, 1);
await second.close();

const local = await open({ approveSubscription: () => true, keepSessionAliveForTasks: false });
await assert.rejects(local.service.events.watch("peer", "build", { unexpected: true }), /arguments/);
const sub = await local.service.events.watch("peer", "build");
await until(() => notices.some(n => n.origin.kind === "extension"));
assert.equal(notices.filter(n => n.origin.kind === "extension").length, 1);
const info = local.background!.getTask(sub);
assert(info?.kind === "mcp");
assert.equal(info.subscription?.cursor, "c1");
assert(local.background!.holdsSession(), "The local subscription still owns a live stream");
assert.equal((await local.background!.stop(sub))?.status, "killed");
assert.equal(closed, 1);
await local.service.events.subscribe("peer", "build");
await local.close();
assert.equal(closed, 2);

const options = { keepSessionAliveForTasks: false };
working = true;
needInput = false;
const resumable = await open(options);
const polls = queried;
await execute(resumable);
const job = resumable.background!.list()[0]!.taskId;
await until(() => !resumable.background!.holdsSession());
assert.equal(queried, polls + 1);
const count = started;
await resumable.close();
assert.equal(cancelled, 1);
const reopened = await open(options);
await until(() => !reopened.background!.holdsSession());
assert.equal(queried, polls + 2);
working = false;
reopened.background!.requestRefresh();
reopened.background!.requestRefresh();
assert(reopened.background!.holdsSession());
assert.equal((await reopened.background!.wait(job, 2000))?.status, "completed");
assert.equal(queried, polls + 3);
assert.equal(started, count);
await reopened.close();
const atCapacity = await open({ autoBackgroundMs: 1 }, "alice", server, 0);
assert.deepEqual(await execute(atCapacity), result);
assert.deepEqual(await execute(atCapacity, "slow"), result);
assert.equal(atCapacity.background!.list().length, 0);
await atCapacity.close();
// A failed snapshot write must keep even an otherwise resumable task resident.
const offline = await open(options);
offline.background!.attach({ store, persistence: {
  async writeTask() { throw new Error("unavailable"); },
} } as any);
working = true;
await execute(offline);
const offlineId = offline.background!.list()[0]!.taskId;
await until(() => offline.active.get(offlineId)?.canReleaseSession() === true);
await offline.background!.flush();
assert(offline.background!.holdsSession());
await offline.background!.stop(offlineId);
await offline.close();
// A manual transfer and the deadline join the same in-flight RPC. Neither can
// start a new call, steal a pending input, or follow a cancelled parent turn.
for (const mode of ["manual", "timer", "input"] as const) {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<AbortSignal>();
  let calls = 0;
  const endpoint = { ...server, clientView: { ...client, tools: {
    ...client.tools,
    call: async (name, args, options) => {
      if (mode === "input") return client.tools.call(name, args, options);
      calls++;
      entered.resolve(options!.signal!);
      await gate.promise;
      return { type: "complete" as const, result };
    },
  } } } satisfies MCPServer;
  const runtime = await open({
    autoBackgroundMs: mode === "timer" ? 5 : undefined,
    elicit: async ({ signal }) => { entered.resolve(signal); await gate.promise; return response; },
  }, "transfer-" + mode, endpoint);
  const background = runtime.background!;
  const parent = new AbortController();
  const call = testToolCall({ environment: new NullEnvironment(), background, id: tool.toolCallId, signal: parent.signal });
  const pending = call.execution.run("mcp", () =>
    executeMcpTool(endpoint, mode === "input" ? "form" : "work", {}, {}, { ...call.ctx, address: "main" }, runtime));
  const rpc = await entered.promise;
  const requestTransfer = call.detach;
  if (mode === "input") {
    assert.deepEqual(await requestTransfer(), { moved: false, reason: "input" });
    gate.resolve();
    assert.deepEqual(await pending, result);
  } else {
    if (mode === "manual") assert.equal((await requestTransfer()).moved, true);
    const receipt = await pending;
    const id = [...runtime.active.keys()][0]!;
    assert.ok(id && JSON.stringify(receipt).includes(id));
    parent.abort();
    assert.equal(rpc.aborted, false);
    gate.resolve();
    assert.equal((await background.wait(id, 2000))?.status, "completed");
    assert.match((await background.readOutput(id)).content, /42/);
    assert.equal(calls, 1);
  }
  assert.deepEqual(await requestTransfer(), { moved: false, reason: "unavailable" });
  await runtime.close();
}
console.log("✓ MCP foreground resume, detach, restore, identity checks, cancellation, replay and safe session release");
