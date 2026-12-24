import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Agent, createHarness, LocalEnvironment } from "operon-agents";
import { askUserQuestionTool, bashTool, MemorySessionRepository } from "operon-agents/advanced";
import { MemoryManagedSessionStore, MemorySessionWork, SessionService, SessionWorker,
  ManagedInvalidRequestError } from "../src/server/index.ts";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "./faux.ts";
import type { FauxResponseStep } from "./faux.ts";
import { REPORT_BUDGET, renderReport } from "../src/server/reports.ts";
import type { SessionReport } from "../src/server/reports.ts";
import type { MessageMode } from "../src/protocol/types.ts";

const say = (text: string) => fauxAssistantMessage(text, { stopReason: "stop" });
const call = (name: string, input: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" });
const message = (text: string) => ({ type: "user.message" as const, content: [{ type: "text" as const, text }] });
function latch() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}
async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "reports-"));
  const repo = new MemorySessionRepository();
  const work = new MemorySessionWork();
  const metadataStore = new MemoryManagedSessionStore();
  const service = new SessionService({ work, metadataStore }).asUser("alice");
  const faux = registerFauxProvider();
  const req = { agent: "default", environment_id: "default" };
  const main = (await service.create(req)).id;
  const thread = (await service.create(req, { reportTo: main })).id;
  const errors: unknown[] = [];
  const worker = () => new SessionWorker({
    harness: createHarness({
      ...faux.harnessModel(), infrastructure: () => ({ sessionRepository: repo, environment: new LocalEnvironment(dir) }),
      config: { eventPublication: "committed", defaults: { ...faux.harnessModel().config.defaults, permission: { mode: "yolo" } } },
    }),
    work, metadataStore, profile: "single-tenant", concurrency: 3, maxAttempts: 1,
    environments: { resolve: () => ({ workDir: dir }) },
    agents: { resolve: ref => {
      if (ref.id === "bad") throw new ManagedInvalidRequestError("bad profile");
      if (ref.id === "outage") throw new Error("unavailable environment");
      return { bindings: { agent: new Agent({ name: "main", model: faux.harnessModel().config.defaults.model,
        tools: [bashTool, askUserQuestionTool], subagents: [new Agent({ name: "helper" })] }) } };
    } },
    inputPollIntervalMs: 10, claimIntervalMs: 10, onError(e) { errors.push(e); },
  });
  let current = worker();
  const events = async (id = main) => (await service.listEvents(id, { limit: 500 })).data;
  const until = async (test: () => Promise<boolean>) => {
    for (let n = 0; n < 500; n++) {
      if (await test()) return;
      await delay(10);
    }
    assert.fail(JSON.stringify({ test: String(test), errors: errors.map(String),
      thread: (await events(thread)).slice(-5), main: (await events()).slice(-5) }));
  };
  const start = async (steps: FauxResponseStep[]) => { faux.setResponses(steps); await current.start(); };
  const restart = async () => { await current.stop(); current = worker(); await current.start(); };
  const send = async (text: string, mode: MessageMode = "follow_up", id = thread) =>
    (await service.delegate(id, { text, operationId: text, mode })).messageId;
  const user = (text: string, id = thread) => service.sendEvents(id, { events: [message(text)] });
  const reports = async () => (await events()).filter(e => e.type === "external.message" && e.source === "session.report");
  const idle = (id = thread) => until(async () => (await service.retrieve(id)).status === "idle" && !await work.peek(id));
  const latest = () => service.latestReport(thread);
  return { service, work, main, thread, until, events, start, restart, send, reports, latest, idle, user, dir, errors, repo,
    async [Symbol.asyncDispose]() {
      await current.stop();
      faux.unregister();
      rmSync(dir, { recursive: true, force: true });
      assert.deepEqual(errors, []);
    },
  };
}

// A resident command holds the worker, but only commands in an earlier
// waking report can cause a second wake.
async function command(delegated: boolean) {
  await using f = await fixture();
  const file = join(f.dir, "exit");
  const cmd = call("Bash", { command: `while [ ! -e "${file}" ]; do sleep 0.02; done; echo done`,
    run_in_background: true, description: "server" });
  await f.start([cmd, say("server running"), ...(delegated ? [say("first receipt")] : []), say("server done"), say("second receipt")]);
  if (delegated) await f.send("start");
  else await f.user("start");
  try {
    await f.until(async () => (await f.reports()).length === 1);
    assert.equal((await f.latest())?.commands.length, 1);
    assert(await f.work.peek(f.thread));
    await f.idle(f.main);
  } finally { writeFileSync(file, ""); }
  await f.until(async () => (await f.reports()).length === 2);
  await f.idle(f.main);
  assert.equal((await f.latest())?.text, "server done");
  assert.equal((await f.events()).filter(e => e.type === "agent.message").length, delegated ? 2 : 0);
}

async function privateConversation() {
  await using f = await fixture();
  let context = "";
  await f.start([say("first"), say("second"), say("third"), ctx => {
    context = JSON.stringify(ctx.messages);
    return say("summary");
  }]);
  for (let i = 0; i < 3; i++) {
    await f.user("change-" + i);
    await f.idle();
  }
  assert.equal((await f.reports()).length, 3);
  assert.equal((await f.events()).length, 3);
  await f.restart();
  await f.user("progress?", f.main);
  await f.idle(f.main);
  for (let i = 0; i < 3; i++) assert.equal(context.split("change-" + i).length, 2);
}

async function batch() {
  await using f = await fixture();
  const hold = latch();
  const seen: string[] = [];
  await f.start([async ctx => { seen.push(JSON.stringify(ctx.messages)); await hold.wait; return say("first"); },
    ctx => { seen.push(JSON.stringify(ctx.messages)); return say("urgent"); },
    ctx => { seen.push(JSON.stringify(ctx.messages)); return say("follow-ups"); },
    ctx => { seen.push(JSON.stringify(ctx.messages)); return say("summary"); }]);
  const first = await f.send("push approved by main");
  await f.until(async () => seen.length === 1);
  const urgent = await f.send("urgent change", "steer");
  const one = await f.send("later change one");
  const two = await f.send("later change two");
  try {
    const store = (await f.repo.open(f.thread))!.store;
    await f.until(async () => (await store.readRecordPage({ limit: 100 })).data.some(r => JSON.stringify(r.record).includes(urgent)));
  } finally { hold.open(); }
  await f.idle();
  await f.idle(f.main);
  assert.match(seen[0]!, /Task from the main agent/);
  assert.match(seen[1]!, /urgent change/);
  assert.doesNotMatch(seen[1]!, /later change/);
  assert.match(seen[2]!, /later change one.*later change two/);
  assert.match(seen[3]!, /follow-ups/);
  assert.equal((await f.reports()).length, 1);
  assert.deepEqual((await f.latest())?.handled, [first, urgent, one, two]);
}

async function children() {
  await using f = await fixture();
  const hold = latch(), dispatch = latch();
  const append = f.work.append.bind(f.work);
  f.work.append = async (...args) => {
    if (args[1][0]?.event.id.startsWith("done_")) await dispatch.wait;
    await append(...args);
  };
  const thread = [call("Agent", { subagent_type: "helper", name: "tests", description: "tests", prompt: "test the code", run_in_background: true }),
    say("waiting for tests"), say("database unchanged"), say("tests passed")];
  const step: FauxResponseStep = async ctx => {
    const history = JSON.stringify(ctx.messages);
    if (history.includes("session.report")) return say("summary");
    if (history.includes("M1")) return thread.shift()!;
    await hold.wait;
    return say("12 tests passed");
  };
  await f.start(Array.from({ length: 7 }, () => step));
  const one = await f.send("M1");
  try {
    await f.idle();
    assert.equal(await f.latest(), undefined);
    hold.open();
    await f.until(async () => !!(await f.work.tasks.children(f.thread))[0]?.result);
    const two = await f.send("M2");
    await f.idle();
    assert.equal(await f.latest(), undefined);
    dispatch.open();
    await f.until(async () => (await f.reports()).length === 1);
    await f.idle(f.main);
    const report = await f.latest();
    assert.deepEqual(report?.handled, [one, two]);
    assert.match(report!.text, /waiting for tests[\s\S]*database unchanged[\s\S]*tests passed/);
    assert.equal((await f.reports()).length, 1);
  } finally { hold.open(); dispatch.open(); }
}

async function stopped() {
  await using f = await fixture();
  const hold = latch();
  await f.start([async (_, opts) => { opts?.signal?.addEventListener("abort", hold.open); await hold.wait; return say("not sent"); },
    say("continued"), say("summary")]);
  const first = await f.send("in progress");
  try {
    await f.until(async () => (await f.events(f.thread)).some(e => e.type === "span.model_request_start"));
    const later = await f.send("unread");
    const retained = await f.send("also unread");
    await f.service.sendEvents(f.thread, { events: [{ type: "user.interrupt" }] });
    await f.idle();
    const report = await f.latest();
    assert.equal(report?.status, "stopped");
    assert.deepEqual(report?.pending, [later, retained]);
    assert.deepEqual(report?.handled, [first]);
    assert.equal((await f.events()).length, 1);
    await f.restart();
    await f.user("change requirements");
    await f.idle();
    await f.idle(f.main);
    const next = await f.latest();
    assert.deepEqual(next?.handled, [later, retained]);
    assert.deepEqual(next?.userMessages, ["change requirements"]);
    assert.equal((await f.events()).filter(e => e.type === "agent.message").length, 1);
  } finally { hold.open(); }
}

async function unopenedStop() {
  for (const agent of ["bad", "outage"]) {
    await using f = await fixture();
    const { id } = await f.service.create({ agent, environment_id: "default" }, { reportTo: f.main });
    const [old] = (await f.user("obsolete", id)).data;
    const task = await f.send("keep this", "follow_up", id);
    await f.service.sendEvents(id, { events: [{ type: "user.interrupt" }] });
    await f.start([]);
    await f.idle(id);
    f.errors.length = 0;
    const discarded = (await f.events(id)).find(e => e.id === old!.id);
    assert.equal(discarded?.type === "user.message" && discarded.disposition, "discarded");
    assert.deepEqual((await f.work.pending(id)).map(entry => entry.event.id), [task]);
    assert.equal((await f.service.latestReport(id))?.status, "stopped");
    assert.equal((await f.work.pending(f.main, { kind: "ready", limit: 1 })).length, 0);
  }
}

async function interruptedReport() {
  await using f = await fixture();
  const first = await f.send("retained");
  const [stop] = (await f.service.sendEvents(f.thread, { events: [{ type: "user.interrupt" }] })).data;
  const lease = (await f.work.acquire(f.thread))!;
  await f.work.settleInputs(f.thread, [stop!.id], "consumed", lease.fence);
  // Lose the holder after the interrupt ACK but before it can save the report.
  await lease.reschedule("handoff");
  const second = await f.send("resume");
  await f.start([say("completed both"), say("summary")]);
  await f.idle();
  await f.idle(f.main);
  const reports = await f.reports();
  assert.equal(reports.length, 2);
  assert.match(reports[0]!.id, /^silent_/);
  assert.match(reports[1]!.id, /^report_/);
  const report = await f.latest();
  assert.equal(report?.status, "completed");
  assert.deepEqual(report.handled, [first, second]);
  assert.equal(report.text, "completed both");
}

async function failures() {
  await using f = await fixture();
  await f.start([say("bad profile received"), say("outage received"), say(""), say("empty received"),
    ...Array.from({ length: 4 }, () => async () => { throw new Error("model failed"); }), say("failure received")]);
  for (const agent of ["bad", "outage"]) {
    const session = await f.service.create({ agent, environment_id: "default" }, { reportTo: f.main });
    const id = await f.send("will fail", "steer", session.id);
    await f.idle(session.id);
    await f.idle(f.main);
    const report = await f.service.latestReport(session.id);
    assert.equal(report?.status, "failed");
    assert.deepEqual(report.handled, [id]);
    assert.match(report.error!, /bad profile|Gave up/);
  }
  assert(f.errors.length >= 2);
  f.errors.length = 0;
  await f.send("silence");
  await f.idle();
  await f.idle(f.main);
  assert.match((await f.latest())!.text, /No answer/);
  await f.send("model error");
  await f.idle();
  await f.idle(f.main);
  assert.equal((await f.latest())?.status, "failed");
  assert.match((await f.latest())!.error!, /model failed/);
}

async function recoverReport(stage: "save" | "append" | "ack") {
  await using f = await fixture();
  const { work } = f;
  const save = work.saveReport.bind(work), append = work.append.bind(work), finish = work.finishReport.bind(work);
  const crash = new Error("crash before " + stage);
  let once = true;
  function fail(where: typeof stage) {
    if (once && where === stage) {
      once = false;
      throw crash;
    }
  }
  work.saveReport = async (...args) => { fail("save"); return save(...args); };
  work.append = async (...args) => {
    if (args[0] === f.main) fail("append");
    return append(...args);
  };
  work.finishReport = async (...args) => { fail("ack"); return finish(...args); };
  const seen: string[] = [];
  await f.start([say("already completed"), ctx => { seen.push(JSON.stringify(ctx.messages)); return say("done"); }]);
  const id = await f.send("do this once");
  await f.until(async () => f.errors.includes(crash));
  await f.restart();
  await f.idle();
  await f.idle(f.main);
  assert.deepEqual(f.errors.splice(0), [crash]);
  assert.equal((await f.reports()).length, 1);
  assert.equal((await work.pendingReports()).length, 0);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.split("already completed").length, 2);
  assert.deepEqual((await f.latest())?.handled, [id]);
  assert.equal((await f.latest())?.status, "completed");
}

async function stopDestination() {
  await using f = await fixture();
  const append = f.work.append.bind(f.work);
  const seen: string[] = [];
  f.work.append = async (...args) => {
    await append(...args);
    if (args[0] === f.main && args[1][0]?.event.id.startsWith("report_")) {
      await f.service.sendEvents(f.main, { events: [{ type: "user.interrupt" }] });
    }
  };
  await f.start([say("delivered result"), ctx => { seen.push(JSON.stringify(ctx.messages)); return say("summary"); }]);
  await f.send("check");
  await f.idle();
  await f.idle(f.main);
  assert.equal((await f.work.pending(f.main)).length, 1);
  await f.restart();
  await f.work.wake(f.main);
  await f.idle(f.main);
  assert.equal(seen.length, 0);
  await f.user("what happened?", f.main);
  await f.idle(f.main);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.split("delivered result").length, 2);
  assert.match(seen[0]!, /what happened/);
}

function boundedReports() {
  const report = {
    id: "summary", from: "thread", status: "completed", handled: ["first", "second"], pending: [],
    text: "result".repeat(4_000), userMessages: ["request".repeat(4_000)], commands: ["server"],
  };
  for (const count of [2, 8, 64]) {
    const batch = Array.from({ length: count }, () =>
      JSON.parse(renderReport(JSON.stringify(report), REPORT_BUDGET / count)) as SessionReport);
    assert(batch.every(r => r.text.endsWith("[truncated]") && r.userMessages[0]?.endsWith("[truncated]")));
    assert.deepEqual(batch[0]?.handled, report.handled);
    assert.deepEqual(batch[0]?.commands, report.commands);
    assert(batch.reduce((sum, r) => sum + r.text.length + r.userMessages.join("").length, 0) <= REPORT_BUDGET);
  }
}

boundedReports();
for (const stage of ["save", "append", "ack"] as const) {
  await recoverReport(stage);
  console.log("PASS report recovery before", stage);
}
for (const test of [interruptedReport, unopenedStop, stopDestination, privateConversation, batch, children, stopped, failures, () => command(true), () => command(false)]) {
  await test();
  console.log("PASS report", String(test).split("\n")[0]);
}
