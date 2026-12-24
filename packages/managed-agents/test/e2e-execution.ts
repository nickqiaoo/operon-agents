import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { Agent, createServerHarness, defineTool } from "operon-agents";
import { z } from "zod";
import { MemoryEventBroadcaster } from "../src/server/broadcast.ts";
import { INTERRUPTION_STATE_KEY, MemorySessionRepository, askUserQuestionTool } from "operon-agents/advanced";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "./faux.ts";
import { SessionWorker, type SessionWorkerOptions } from "../src/server/session-worker.ts";
import { SessionService } from "../src/server/session-service.ts";
import { MemorySessionWork } from "../src/server/work-memory.ts";
import type { RestingState } from "../src/server/work.ts";
import { MemoryManagedSessionStore } from "../src/server/metadata.ts";
import { ManagedConflictError } from "../src/server/errors.ts";
import { createTaskExecutor } from "../src/server/tasks.ts";
import { INBOX_LIMIT } from "../src/server/inbox.ts";

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}
async function until(fn: () => Promise<boolean>, ms = 3500) {
  const end = Date.now() + ms;
  while (!await fn()) {
    if (Date.now() > end) assert.fail("Timeout: " + fn);
    await delay(10);
  }
}
const say = (text: string) => fauxAssistantMessage(text, { stopReason: "stop" });
const text = (text: string) => ({ type: "text" as const, text });
async function fixture(ttlMs = 2000) {
  const faux = registerFauxProvider();
  const repo = new MemorySessionRepository();
  const work = new MemorySessionWork({ ttlMs });
  const metadataStore = new MemoryManagedSessionStore();
  const service = new SessionService({ work, metadataStore }).asUser("alice");
  const { id } = await service.create({ agent: "default", environment_id: "default" });
  const errors: unknown[] = [];
  const makeHarness = () => createServerHarness({ ...faux.harnessModel(), infrastructure: () => ({ sessionRepository: repo }) });
  const create = async (options: Partial<SessionWorkerOptions> = {}) => new SessionWorker({
    harness: await makeHarness(), work, metadataStore, environments: { resolve: () => ({ workDir: "/" }) },
    concurrency: 1, inputPollIntervalMs: 15, renewIntervalMs: 40, claimIntervalMs: 15,
    onError: e => errors.push(e), ...options,
  });
  const send = () => service.sendEvents(id, { events: [{ type: "user.message", content: [text("hello")] }] });
  const history = async () => (await service.listEvents(id)).data;
  const status = async () => (await service.retrieve(id)).status;
  const closed = async () => !await work.peek(id);
  return { work, id, errors, service, repo, faux, create, send, history, status, closed, metadataStore };
}

/** Several distinct scheduler states appear idle to a client. Check what the
 * worker actually releases, without acquiring another lease in the test. */
function observeRootReleases(f: Awaited<ReturnType<typeof fixture>>) {
  const states: (RestingState | undefined)[] = [];
  const claim = f.work.claim.bind(f.work);
  f.work.claim = async () => {
    const lease = await claim();
    if (lease?.sessionId === f.id) {
      const release = lease.release.bind(lease);
      lease.release = state => { states.push(state); return release(state); };
    }
    return lease;
  };
  return states;
}

// MemorySessionRepository returns the same store on every open. Instrument it
// once, including the first lease which creates the runtime session.
function countInterruptReads(repo: MemorySessionRepository) {
  const create = repo.create.bind(repo);
  let reads = 0;
  repo.create = async input => {
    const handle = await create(input);
    const getState = handle.store.getState.bind(handle.store);
    handle.store.getState = key => {
      if (key === INTERRUPTION_STATE_KEY) reads++;
      return getState(key);
    };
    return handle;
  };
  return () => reads;
}

async function recoverOutput(afterCommit: boolean, fault = "agent.message") {
  const f = await fixture();
  let failures = 0;
  let calls = 0;
  let executions = 0;
  const previews: string[] = [];
  const broadcaster = new MemoryEventBroadcaster();
  broadcaster.subscribe(f.id, e => { if (e.type === "event_start") previews.push(e.event.id); });
  const tool = defineTool({ name: "Echo", description: "echo", parameters: z.object({}),
    execute: () => { executions++; return "echo"; } });
  const useTool = fault.startsWith("agent.tool");
  const write = f.work.recordOutput.bind(f.work);
  f.work.recordOutput = async (...args) => {
    if (args[1].some(e => e.type === fault) && failures < 2) {
      failures++;
      if (afterCommit) await write(...args);
      throw new Error("connection lost");
    }
    await write(...args);
  };
  f.faux.setResponses([...(useTool ? [fauxAssistantMessage(fauxToolCall("Echo", {}), { stopReason: "toolUse" })] : []),
    async () => { calls++; return say("one answer"); }]);
  const opts = { broadcaster, agents: { resolve: () => ({ config: { permission: { mode: "yolo" as const } }, bindings: { extraTools: [tool] } }) } };
  const first = await f.create(opts);
  const next = await f.create(opts);
  try {
    await f.send();
    await first.start();
    await until(async () => failures === 2 && await f.closed());
    await first.stop();
    await assert.rejects(f.service.archive(f.id), ManagedConflictError);
    await assert.rejects(f.service.delete(f.id), ManagedConflictError);
    assert.equal(await f.status(), "rescheduling");
    await next.start();
    await until(async () => await f.closed() && await f.status() === "idle");
    const history = await f.history();
    assert.equal(calls, 1);
    assert.equal(executions, useTool ? 1 : 0, JSON.stringify(history));
    assert.equal(history.filter(e => e.type === "agent.message").length, 1);
    const starts = history.filter(e => e.type === "span.model_request_start");
    const ends = history.filter(e => e.type === "span.model_request_end");
    assert.equal(starts.length, useTool ? 2 : 1);
    assert.deepEqual(ends.map(e => e.model_request_start_id), starts.map(e => e.id));
    assert(ends.every(e => e.model_usage && !e.is_error));
    if (useTool) {
      const uses = history.filter(e => e.type === "agent.tool_use");
      const results = history.filter(e => e.type === "agent.tool_result");
      assert.equal(uses.length, 1);
      assert.equal(results.length, 1);
      assert.equal(results[0]?.tool_use_id, uses[0]!.id);
    } else if (fault === "agent.message") {
      assert.deepEqual(previews, history.filter(e => e.type === "agent.message").map(e => e.id));
    }
    assert.equal(history.filter(e => e.type === "session.status_idle").length, 1);
    const end = history.at(-1);
    assert(end?.type === "session.status_idle" && end.stop_reason.type === "end_turn" && end.stop_reason.outcome === "completed");
    assert.equal((await f.work.pending(f.id)).length, 0);
  } finally { await first.stop(); await next.stop(); f.faux.unregister(); }
}

/** Stop the worker after the runtime committed but the managed tool event failed. */
async function transferOnToolEvent(
  f: Awaited<ReturnType<typeof fixture>>, worker: SessionWorker, options: Partial<SessionWorkerOptions>,
  trigger: () => unknown, fault: "agent.tool_result" | "agent.tool_use" = "agent.tool_result",
) {
  const write = f.work.recordOutput.bind(f.work);
  f.work.recordOutput = async (...args) => {
    if (args[0] === f.id && args[1].some(e => e.type === fault)) throw new Error("connection lost");
    await write(...args);
  };
  await trigger();
  await until(async () => await f.closed() && await f.status() === "rescheduling");
  await worker.stop();
  f.work.recordOutput = write;
  const next = await f.create(options);
  try {
    await next.start();
    await until(async () => await f.closed() && await f.status() === "idle");
  } finally { await next.stop(); }
}

async function repairIsolation() {
  const f = await fixture(10_000);
  const { work } = f;
  const bob = new SessionService({ work, metadataStore: f.metadataStore }).asUser("bob");
  const other = await bob.create({ agent: "default", environment_id: "default" });
  const a = (await work.acquire(f.id))!;
  const b = (await work.acquire(other.id))!;
  const aliceTasks = createTaskExecutor(work, a, "alice", undefined, {});
  const bobTasks = createTaskExecutor(work, b, "bob", undefined, {});
  assert(aliceTasks && bobTasks);
  const req = { runId: "r", parent: "main", type: "review", toolCallId: "call_1", prompt: "check", background: true };
  const append = work.append.bind(work);
  work.append = async () => { throw new Error("initial disconnect"); };
  for (let i = 0; i < 32; i++) {
    await assert.rejects(aliceTasks.submit({ ...req, invocationId: String(i) }), /initial disconnect/);
  }
  await assert.rejects(bobTasks.submit({ ...req, invocationId: "b" }), /initial disconnect/);
  await work.refreshes.schedule(f.id, Date.now() - 200, a.fence);
  await work.refreshes.schedule(other.id, Date.now() - 100, b.fence);
  await a.release();
  await b.release();
  const poison = new Set((await work.tasks.outbox()).map(t => t.childId));
  assert.equal(poison.size, 32);
  let failures = 0, expiredChecks = 0, refreshes = 0, deliveries = 0, wakes = 0;
  work.append = async (id, ...args) => {
    if (poison.has(id)) { failures++; throw new Error("alice unavailable"); }
    if (id === f.id) throw new Error("refresh failed");
    if (id === other.id) refreshes++;
    else deliveries++;
    await append(id, ...args);
  };
  const expired = work.tasks.expired.bind(work.tasks);
  work.tasks.expired = async now => ++expiredChecks === 1 ? ["expired-a", "expired-b"] : expired(now);
  work.wake = async id => {
    if (id === "expired-a") throw new Error("wake failed");
    if (id === "expired-b") wakes++;
  };
  // Observe only repair operations. Do not consume their inbox entries.
  work.claim = async () => undefined;
  const worker = await f.create();
  try {
    await worker.start();
    await until(async () => deliveries === 1 && expiredChecks >= 2 && refreshes >= 1);
    assert.equal(failures, 32, "a whole failing page must back off before the next poll");
    assert.equal(wakes, 1);
    assert.equal(f.errors.length, 34);
    assert(!(await work.refreshes.due()).some(r => r.sessionId === f.id));
    assert.equal((await work.tasks.outbox()).length, 0);
    assert.equal((await work.pending(other.id)).length, 1, "refresh keeps a stable delivery id");
    assert.equal((await work.tasks.page(other.id, 1))[0]?.status, "running");
  } finally { await worker.stop(); f.faux.unregister(); }
}

async function partialAnswers(scenario: "ordinary" | "disconnect" | "duplicates" | "many" = "ordinary") {
  const f = await fixture();
  const released = observeRootReleases(f);
  const interruptReads = countInterruptReads(f.repo);
  const agent = new Agent({ name: "main", model: f.faux.harnessModel().config.defaults.model, tools: [askUserQuestionTool] });
  const options = { agents: { resolve: () => ({ bindings: { agent } }) } };
  const worker = await f.create(options);
  const count = scenario === "many" ? INBOX_LIMIT + 8 : 2;
  const recent = async () => (await f.service.listEvents(f.id, { order: "desc", limit: count * 3 + 10 })).data;
  const names = Array.from({ length: count }, (_, i) => "question " + i);
  f.faux.setResponses([fauxAssistantMessage(names.map(question =>
    fauxToolCall("AskUserQuestion", { questions: [{ question, options: [{ label: "A" }, { label: "B" }] }] })),
    { stopReason: "toolUse" }), say("answered")]);
  try {
    await f.send();
    await worker.start();
    await until(async () => await f.closed() && await f.status() === "idle");
    assert.equal(released.at(-1), "waiting_input");
    assert.equal(interruptReads(), 0, "creating and pausing the session needs no lookup");
    const questions = (await recent()).filter(e => e.type === "agent.custom_tool_use");
    assert.equal(questions.length, count);
    const reply = (id: string) => ({ type: "user.custom_tool_result" as const, custom_tool_use_id: id, content: [text("A")] });
    let largestAck = 0;
    const settle = f.work.settleInputs.bind(f.work);
    f.work.settleInputs = async (...args) => {
      largestAck = Math.max(largestAck, args[1].length);
      await settle(...args);
    };
    if (scenario === "duplicates") {
      // Distinct submissions for the same question cross several page boundaries.
      const lease = (await f.work.acquire(f.id))!;
      for (let batch = 0; batch < 12; batch++) {
        await f.service.sendEvents(f.id, { events: Array.from({ length: 50 }, () => ({
          type: "user.custom_tool_result" as const, custom_tool_use_id: questions[0]!.id, content: [text("superseded")],
        })) });
      }
      await f.service.sendEvents(f.id, { events: [reply(questions[0]!.id)] });
      await lease.release();
    } else {
      const replies = questions.slice(0, -1).map(question => reply(question.id));
      while (replies.length) await f.service.sendEvents(f.id, { events: replies.splice(0, 40) });
    }
    await until(async () => await f.closed() && await f.status() === "idle");
    assert.equal(released.at(-1), "waiting_input");
    const remaining = await f.work.pending(f.id);
    assert.equal(remaining.length, count - 1);
    const answer = remaining[0]!.event;
    assert(answer.type === "user.custom_tool_result" && answer.content[0]?.text === "A");
    const finish = () => f.service.sendEvents(f.id, { events: [reply(questions.at(-1)!.id)] });
    if (scenario === "disconnect") await transferOnToolEvent(f, worker, options, finish);
    else await finish();
    await until(async () => await f.closed() && (await recent()).some(e => e.type === "agent.message"));
    assert.equal(released.at(-1), "idle");
    assert.equal((await f.work.pending(f.id)).length, 0);
    assert(largestAck <= Math.max(INBOX_LIMIT, count));
    const results = (await recent()).filter(e => e.type === "agent.tool_result");
    assert.deepEqual(results.map(e => e.tool_use_id).sort(), questions.map(e => e.id).sort());
    if (scenario !== "disconnect") assert.deepEqual(f.errors, []);
    if (scenario === "ordinary") {
      assert.equal(interruptReads(), released.length - 1, "one read per reopen, including partial and final replies");
    }
  } finally { await worker.stop(); f.faux.unregister(); }
}

async function deleteAfterIdle() {
  const f = await fixture();
  const hold = gate();
  const broadcaster = new MemoryEventBroadcaster();
  const worker = await f.create({ broadcaster, agents: { resolve: () => ({ bindings: { release: () => hold.wait } }) } });
  let close: Promise<void> | undefined;
  broadcaster.subscribe(f.id, e => {
    if (e.type === "session.status_idle") {
      close = f.service.delete(f.id);
      void close.catch(() => {});
    }
  });
  f.faux.setResponses([say("ok")]);
  try {
    await f.send();
    await worker.start();
    await until(async () => (await f.history()).some(e => e.type === "session.status_idle"));
    assert(!close, "idle must follow teardown");
    hold.open();
    await until(async () => !!close);
    await close;
    await assert.rejects(f.service.retrieve(f.id));
  } finally { hold.open(); await worker.stop(); f.faux.unregister(); }
}

async function volatileQueueRestart() {
  // Only the queue is lost. The session catalog and transcript survive the restart.
  const f = await fixture();
  const work = new MemorySessionWork();
  const service = new SessionService({ work, metadataStore: f.metadataStore }).asUser("alice");
  const before = await f.create();
  const after = await f.create({ work });
  let continued = false;
  f.faux.setResponses([say("saved context"), async ctx => {
    continued = JSON.stringify(ctx.messages).includes("saved context");
    return say("reopened");
  }]);
  try {
    await f.send();
    await before.start();
    await until(async () => await f.closed() && (await f.history()).some(e => e.type === "agent.message"));
    await before.stop();
    await service.sendEvents(f.id, { events: [{ type: "user.message", content: [text("continue")] }] });
    await after.start();
    await until(async () => continued && !await work.peek(f.id));
    assert.equal((await service.listEvents(f.id)).data.filter(e => e.type === "agent.message").length, 1);
  } finally { await before.stop(); await after.stop(); f.faux.unregister(); }
}

async function deleteRace() {
  const f = await fixture();
  const checked = gate();
  const unpause = gate();
  const append = f.work.append.bind(f.work);
  f.work.append = async (...args) => { checked.open(); await unpause.wait; return append(...args); };
  const worker = await f.create();
  const sent = f.send();
  try {
    await checked.wait;
    await f.service.delete(f.id);
    await worker.start();
    await until(async () => (await f.metadataStore.get(f.id, { includeDeleted: true }))?.deletedAt !== undefined && await f.closed());
    unpause.open();
    await assert.rejects(sent, ManagedConflictError);
    assert.deepEqual(await f.work.pending(f.id), []);
    assert.equal((await f.work.statuses([f.id])).get(f.id), "terminated");
  } finally { unpause.open(); await worker.stop(); f.faux.unregister(); }
}

async function retainedDelete() {
  const f = await fixture();
  const worker = await f.create();
  f.faux.setResponses([say("retained")]);
  try {
    await f.send();
    await worker.start();
    await until(async () => await f.closed() && (await f.history()).some(e => e.type === "agent.message"));
    const before = await f.history();
    const wake = f.work.wake.bind(f.work);
    let fail = true;
    f.work.wake = async id => {
      if (fail) { fail = false; throw new Error("wake unavailable"); }
      return wake(id);
    };
    await assert.rejects(f.service.delete(f.id), /wake unavailable/);
    await f.service.delete(f.id);
    await until(async () => !!(await f.repo.get(f.id))?.deletedAt && await f.closed());
    await f.service.delete(f.id);
    await assert.rejects(f.service.listEvents(f.id), /not found/);
    await assert.rejects(f.send(), /not found/);
    const bob = new SessionService({ work: f.work, metadataStore: f.metadataStore }).asUser("bob");
    await assert.rejects(bob.delete(f.id), /not found/);
    assert((await f.metadataStore.get(f.id, { includeDeleted: true }))?.deletedAt);
    assert.equal(await f.repo.open(f.id), undefined);
    assert.deepEqual((await f.work.listEvents(f.id, { limit: 100 })).data, before);
    assert.deepEqual(f.errors, []);
  } finally { await worker.stop(); f.faux.unregister(); }
}

async function archiveRace() {
  const f = await fixture();
  const checked = gate();
  const unpause = gate();
  const append = f.work.append.bind(f.work);
  f.work.append = async (...args) => { checked.open(); await unpause.wait; return append(...args); };
  const sent = f.send();
  await checked.wait;
  await f.service.archive(f.id);
  unpause.open();
  await assert.rejects(sent, ManagedConflictError);
  assert.deepEqual(await f.history(), []);
  f.faux.unregister();
}

async function invalidAgent() {
  const f = await fixture();
  const released = observeRootReleases(f);
  const worker = await f.create({ defaultAgentId: "different" });
  try {
    await f.send();
    await worker.start();
    await until(async () => f.errors.length > 0 && await f.closed());
    assert.equal(await f.status(), "idle");
    assert.deepEqual(released, ["failed"]);
    assert.equal((await f.work.pending(f.id)).length, 0);
    assert.equal((await f.history()).filter(e => e.type === "session.error").length, 1);
  } finally { await worker.stop(); f.faux.unregister(); }
}

async function childWakeup(disconnect?: "use" | "result") {
  const f = await fixture();
  const released = observeRootReleases(f);
  const agent = new Agent({ name: "main", model: f.faux.harnessModel().config.defaults.model,
    subagents: [new Agent({ name: "reviewer" })] });
  // The poll interval deliberately exceeds the test deadline. Each completion frees a slot.
  const options = { agents: { resolve: () => ({ bindings: { agent } }) } };
  const worker = await f.create({ ...options, claimIntervalMs: 30_000 });
  const hold = gate();
  let insideChild = false;
  f.faux.setResponses([fauxAssistantMessage(fauxToolCall("Agent", {
    name: "amy", subagent_type: "reviewer", prompt: "check", description: "review",
  }), { stopReason: "toolUse" }), async () => { insideChild = true; await hold.wait; return say("yes"); }, say("done")]);
  try {
    const start = async () => { await f.send(); await worker.start(); };
    if (disconnect === "use") {
      hold.open();
      await transferOnToolEvent(f, worker, options, start, "agent.tool_use");
    } else {
      await start();
      await until(async () => insideChild);
      assert.equal(released.at(-1), "waiting_child");
      assert.equal(await f.status(), "running");
      if (disconnect === "result") await transferOnToolEvent(f, worker, options, hold.open);
      else hold.open();
    }
    assert(insideChild);
    await until(async () => await f.closed() && await f.status() === "idle");
    assert.equal(released.at(-1), "idle");
    const history = await f.history();
    const uses = history.filter(e => e.type === "agent.tool_use");
    const results = history.filter(e => e.type === "agent.tool_result");
    assert.equal(uses.length, 1, JSON.stringify(history));
    assert.deepEqual(results.map(r => r.tool_use_id), [uses[0]!.id]);
    if (!disconnect) assert.deepEqual(f.errors, []);
  } finally { hold.open(); await worker.stop(); f.faux.unregister(); }
}

async function expiredLease() {
  const f = await fixture(160);
  const claim = f.work.claim.bind(f.work);
  f.work.claim = async () => {
    const lease = await claim();
    if (lease) lease.renew = async () => { throw new Error("renew unavailable"); };
    return lease;
  };
  const hold = gate();
  let started = false;
  f.faux.setResponses([async () => { started = true; await hold.wait; return say("stale answer"); }]);
  const worker = await f.create({ claimIntervalMs: 5000 });
  try {
    const sent = await f.send();
    await worker.start();
    await until(async () => started);
    await until(f.closed);
    // No takeover, cancel or worker shutdown can mask stale writes during this window.
    hold.open();
    await delay(100);
    await worker.stop();
    const log = await (await f.repo.open(f.id))!.store.readRecordPage({ limit: 128 });
    assert(!log.data.some(r => JSON.stringify(r.record).includes("stale answer")));
    f.work.claim = claim;
    const next = await f.create();
    try {
      await next.start();
      await until(async () => await f.closed() && await f.status() === "idle");
      const result = (await f.service.listEvents(f.id, { page: sent.result_page })).data;
      const end = result.at(-1);
      assert(end?.type === "session.status_idle" && end.stop_reason.type === "end_turn" &&
        end.stop_reason.outcome === "failed" && end.stop_reason.error.type === "worker_lost");
      assert(!result.some(e => e.type === "agent.message"));
    } finally { await next.stop(); }
  } finally { hold.open(); await worker.stop(); f.faux.unregister(); }
}

async function stopDuringOpen() {
  const f = await fixture();
  const opened = gate(), resume = gate();
  const harness = await createServerHarness({ ...f.faux.harnessModel(), infrastructure: () => ({ sessionRepository: f.repo }) });
  const worker = await f.create({ harness });
  harness.sessions.onOpened(async () => { opened.open(); await resume.wait; });
  const next = await f.create();
  f.faux.setResponses([say("once")]);
  try {
    await f.send();
    await worker.start();
    await opened.wait;
    const stopped = worker.stop();
    resume.open();
    await stopped;
    assert(await f.closed());
    assert.equal((await f.work.pending(f.id)).length, 1);
    await next.start();
    await until(async () => await f.closed() && (await f.work.pending(f.id)).length === 0);
    assert.equal((await f.history()).filter(e => e.type === "agent.message").length, 1);
    assert.equal(await f.status(), "idle");
    assert.deepEqual(f.errors, []);
  } finally { resume.open(); await worker.stop(); await next.stop(); f.faux.unregister(); }
}

async function stopDuringClaim() {
  const f = await fixture(40);
  const abandoned = await f.work.acquire(f.id);
  assert(abandoned);
  await delay(50);
  const claimed = gate();
  const finish = gate();
  const claim = f.work.claim.bind(f.work);
  f.work.claim = async () => {
    const lease = await claim();
    claimed.open();
    await finish.wait;
    return lease;
  };
  const worker = await f.create();
  try {
    await worker.start();
    await claimed.wait;
    const stopped = worker.stop();
    finish.open();
    await stopped;
    assert.equal(await f.status(), "rescheduling");
    assert(await f.closed());
    assert.deepEqual(f.errors, []);
  } finally { finish.open(); await worker.stop(); f.faux.unregister(); }
}

async function deploymentGuard() {
  const f = await fixture();
  Object.defineProperty(f.work, "distributed", { value: true });
  const worker = await f.create();
  try {
    await f.send();
    await assert.rejects(worker.start(), /shared, fenced session repository/);
    assert.equal((await f.work.pending(f.id)).length, 1);
    assert(!await f.work.peek(f.id));
    assert.equal(await f.repo.get(f.id), undefined);
    Object.defineProperty(f.repo, "distributed", { value: true });
    const localCatalog = await f.create();
    try {
      await assert.rejects(localCatalog.start(), /shared managed session store/);
      assert.equal((await f.work.pending(f.id)).length, 1);
      assert(!await f.work.peek(f.id));
    } finally { await localCatalog.stop(); }
  } finally { await worker.stop(); f.faux.unregister(); }
}

async function missingCatalog() {
  const f = await fixture();
  const wrong = await f.create({ metadataStore: new MemoryManagedSessionStore() });
  const right = await f.create();
  f.faux.setResponses([say("recovered")]);
  try {
    await f.send();
    await wrong.start();
    await until(async () => await f.closed() && await f.status() === "rescheduling");
    await wrong.stop();
    assert.equal((await f.work.pending(f.id)).length, 1);
    assert.equal(await f.repo.get(f.id), undefined);
    await right.start();
    await until(async () => await f.closed() && await f.status() === "idle");
    assert.equal((await f.history()).filter(e => e.type === "agent.message").length, 1);
  } finally { await wrong.stop(); await right.stop(); f.faux.unregister(); }
}

async function coldOpen() {
  const f = await fixture();
  const get = f.repo.get.bind(f.repo);
  const open = f.repo.open.bind(f.repo);
  let reads = 0;
  let opens = 0;
  let recoveryScans = 0;
  let tailReads = 0;
  const interruptReads = countInterruptReads(f.repo);
  f.repo.get = (...args) => { reads++; return get(...args); };
  f.repo.open = async (...args) => {
    opens++;
    const handle = await open(...args);
    if (handle) {
      const records = handle.store.readRecords.bind(handle.store);
      handle.store.readRecords = opts => {
        if (opts?.fromCheckpoint) tailReads++;
        return records(opts);
      };
      const page = handle.store.readRecordPage.bind(handle.store);
      handle.store.readRecordPage = opts => {
        if (opts.address === "main" && opts.limit === 128 && opts.order === "desc") recoveryScans++;
        return page(opts);
      };
    }
    return handle;
  };
  const first = await f.create();
  const lost = await f.create({ harness: await createServerHarness(f.faux.harnessModel()) });
  const second = await f.create();
  let calls = 0;
  f.faux.setResponses([async () => { calls++; return say("first"); }, async () => { calls++; return say("second"); }]);
  try {
    await f.send();
    await first.start();
    await until(async () => calls === 1 && await f.closed());
    await first.stop();
    assert.equal(interruptReads(), 0, "a new session starts without a pause");
    await f.send();
    assert.equal(interruptReads(), 0, "accepting input does not load runtime state");
    f.faux.setResponses([async () => { calls++; return say("clean reopen"); }, async () => { calls++; return say("third"); }]);
    const clean = await f.create();
    try {
      await clean.start();
      await until(async () => calls === 2 && await f.closed());
      assert.equal(recoveryScans, 0);
      assert.equal(tailReads, 1, "assembly, lifecycle recovery and routing reuse the same cold log");
      assert.equal(interruptReads(), 1, "the entire lease shares one restored interruption state");
    } finally { await clean.stop(); }
    await f.send();
    await lost.start();
    await until(async () => f.errors.length > 0 && await f.closed());
    await lost.stop();
    assert.match(String(f.errors[0]), /not found/);
    assert.equal(calls, 2);
    assert.equal((await f.work.pending(f.id)).length, 1);
    await second.start();
    await until(async () => calls === 3 && await f.closed());
    assert.equal(reads, 0);
    assert.equal(opens, 3);
    assert.equal(interruptReads(), 2, "a new worker restores state once on takeover");
    assert.equal((await f.work.pending(f.id)).length, 0);
  } finally { await first.stop(); await lost.stop(); await second.stop(); f.faux.unregister(); }
}

/** Work that no attempt can finish ends, instead of coming back every minute forever. */
async function givesUp() {
  const f = await fixture();
  // The backoff between attempts is the table's business. Skip it here.
  const claim = f.work.claim.bind(f.work);
  f.work.claim = async () => {
    const lease = await claim();
    if (!lease) return lease;
    const reschedule = lease.reschedule.bind(lease);
    lease.reschedule = async reason => {
      await reschedule(reason);
      (f.work as unknown as { rows: Map<string, { retryAt?: number }> }).rows.get(f.id)!.retryAt = undefined;
    };
    return lease;
  };
  let opens = 0, broken = true;
  const worker = await f.create({ maxAttempts: 3, environments: { resolve: () => {
    opens++;
    if (broken) throw new Error("sandbox unavailable");
    return { workDir: "/" };
  } } });
  f.faux.setResponses([async () => say("back")]);
  try {
    await f.send();
    await worker.start();
    await until(async () => await f.closed() && await f.status() === "idle");
    assert.equal(opens, 3, "the attempt that gives up does not open the session");
    assert.equal((await f.work.pending(f.id)).length, 0);
    const history = await f.history();
    const last = history.at(-1)!;
    assert(last.type === "session.status_idle" && last.stop_reason.type === "end_turn" && last.stop_reason.outcome === "failed"
      && last.stop_reason.error.type === "retries_exhausted", JSON.stringify(last));
    assert(history.some(e => e.type === "user.message" && e.disposition === "failed"));
    broken = false;
    await f.send();
    await until(async () => (await f.history()).some(e => e.type === "agent.message"));
    assert.equal(opens, 4, "a new message starts over with a full set of attempts");
  } finally { await worker.stop(); f.faux.unregister(); }
}

/** A session that takes its worker down leaves no failure behind, only an expired lease. */
async function countsLostHolders() {
  const f = await fixture(20);
  let opens = 0;
  await f.send();
  for (let i = 0; i < 3; i++) {
    const lease = await f.work.claim();
    assert.equal(lease?.failures, i);
    await delay(30);
  }
  // Longer than the lease lasts here, so the worker itself needs a renewal to survive.
  const worker = await f.create({ maxAttempts: 3, renewIntervalMs: 5, environments: { resolve: () => { opens++; return { workDir: "/" }; } } });
  try {
    await worker.start();
    await until(async () => await f.closed() && await f.status() === "idle");
    assert.equal(opens, 0);
    assert.equal((await f.work.pending(f.id)).length, 0);
  } finally { await worker.stop(); f.faux.unregister(); }
}

/** Rolling restarts are no reason to give a session up. A finished turn clears earlier failures. */
async function handoffIsNoFailure() {
  const f = await fixture();
  try {
    await f.work.wake(f.id);
    for (let i = 0; i < 20; i++) {
      const lease = (await f.work.claim())!;
      assert(lease, "a handoff is taken over at once");
      assert.equal(lease.failures, 0);
      assert.equal(lease.retry, i > 0, "the next holder still knows the work is unfinished");
      await lease.reschedule("handoff");
    }
    const failing = (await f.work.claim())!;
    await failing.reschedule("failure");
    assert.equal(await f.work.claim(), undefined, "a failure waits out its backoff");
    const next = (await f.work.acquire(f.id))!;
    assert.equal(next.failures, 1);
    await next.settleOutput();
    await next.reschedule("handoff");
    assert.equal((await f.work.claim())!.failures, 0);
  } finally { f.faux.unregister(); }
}

for (const test of [
  givesUp, countsLostHolders, handoffIsNoFailure,
  deploymentGuard, stopDuringClaim, stopDuringOpen, missingCatalog, coldOpen, deleteAfterIdle, archiveRace, deleteRace, retainedDelete,
  volatileQueueRestart, invalidAgent, partialAnswers, () => partialAnswers("disconnect"),
  () => partialAnswers("duplicates"), () => partialAnswers("many"),
  repairIsolation,
  childWakeup, () => childWakeup("result"), () => childWakeup("use"), expiredLease,
  () => recoverOutput(false), () => recoverOutput(true), () => recoverOutput(false, "span.model_request_start"),
  () => recoverOutput(false, "agent.tool_use"), () => recoverOutput(false, "agent.tool_result"),
  () => recoverOutput(true, "agent.tool_result")]) {
  await test();
  console.log("PASS", test.name || String(test));
}
