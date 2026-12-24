/** What a message, a stop, a background command, a repeated provider call id or a delegated prompt must not do to a dispatched child. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Agent, createHarness, createServerHarness, LocalEnvironment } from "operon-agents";
import { askUserQuestionTool, bashTool, MemorySessionRepository, replayContext } from "operon-agents/advanced";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "./faux.ts";
import type { FauxResponseStep } from "./faux.ts";
import { MemoryManagedSessionStore, MemorySessionWork, SessionService, SessionWorker } from "../src/server/index.ts";
import type { ManagedInputEvent } from "../src/protocol/types.ts";

type Args = Parameters<typeof fauxToolCall>[1];

const say = (text: string) => fauxAssistantMessage(text, { stopReason: "stop" });
const call = (name: string, args: Args, id?: string) =>
  fauxAssistantMessage(fauxToolCall(name, args, id ? { id } : undefined), { stopReason: "toolUse" });
const child = (prompt: string, options: Args = {}, id?: string) =>
  call("Agent", { subagent_type: "reviewer", prompt, description: prompt, ...options }, id);
const message = (text: string): ManagedInputEvent => ({ type: "user.message", content: [{ type: "text", text }] });
const question = { questions: [{ question: "Which?", header: "Pick", multiSelect: false,
  options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] }] };

/** With `localDir`, a single-tenant worker whose sessions run commands there. */
async function fixture(responses: FauxResponseStep[], { localDir, concurrency = localDir ? 2 : 1 }: { localDir?: string; concurrency?: number } = {}) {
  const faux = registerFauxProvider();
  faux.setResponses(responses);
  const { config, ...model } = faux.harnessModel();
  const repository = new MemorySessionRepository();
  const work = new MemorySessionWork();
  const metadataStore = new MemoryManagedSessionStore();
  const alice = new SessionService({ metadataStore, work }).asUser("alice");
  const session = await alice.create({ agent: "default", environment_id: "default" });
  const defaults = { ...config.defaults, subagents: { workflowTool: true } };
  const harness = localDir
    ? createHarness({
        infrastructure: () => ({ sessionRepository: repository, environment: new LocalEnvironment(localDir) }), ...model,
        config: { eventPublication: "committed", defaults: { ...defaults, permission: { mode: "yolo" } } },
      })
    : await createServerHarness({
        infrastructure: () => ({ sessionRepository: repository }), ...model,
        config: { defaults: { ...defaults, permission: { mode: "workspace" } } },
      });
  const errors: unknown[] = [];
  const opens: string[] = [];
  const worker = new SessionWorker({
    harness, metadataStore, work, concurrency, ...(localDir ? { profile: "single-tenant" } : {}),
    environments: { resolve: (_, ctx) => {
      opens.push(ctx.sessionId);
      return { workDir: localDir ?? "/" };
    } },
    agents: { resolve: () => ({ bindings: { agent: new Agent({
      name: "main", model: config.defaults.model, tools: [askUserQuestionTool, ...(localDir ? [bashTool] : [])],
      subagents: [new Agent({ name: "reviewer", tools: [askUserQuestionTool] })],
    }) } }) },
    claimIntervalMs: 10, inputPollIntervalMs: 15, renewIntervalMs: 100,
    onError(error) { errors.push(error); },
  });
  const events = async (id = session.id) => (await alice.listEvents(id, { limit: 500 })).data;
  const until = async (what: string, check: () => Promise<boolean> | boolean) => {
    for (let i = 0; i < 250; i++) {
      if (errors.length) throw errors[0];
      if (await check()) return;
      await sleep(15);
    }
    assert.fail(`${what}: ${JSON.stringify({ opens, tasks: await work.tasks.children(session.id), events: (await events()).slice(-10) })}`);
  };
  const said = (text: string, id = session.id) => until(`waiting for "${text}"`, async () =>
    (await events(id)).some(e => e.type === "agent.message" && e.content.some(b => b.text === text)) && !await work.peek(id));
  const transcript = async (id = session.id) => {
    const context = await replayContext((await repository.open(id))!.store);
    return context.messages.filter(m => m.role === "user").map(m => ({
      text: typeof m.content === "string" ? m.content : m.content.map(part => part.type === "text" ? part.text : "").join(""),
      origin: context.originOf(m),
    })).filter(m => m.origin?.kind !== "injection");
  };
  await worker.start();
  return {
    alice, session, work, errors, opens, events, until, said, transcript, repository,
    async [Symbol.asyncDispose]() {
      await worker.stop();
      faux.unregister();
      assert.deepEqual(errors, []);
    },
  };
}

/** Holds a model answer until something else has happened, or the run is stopped. */
function held(answer: ReturnType<typeof call>) {
  let release!: () => void;
  const open = new Promise<void>(resolve => { release = resolve; });
  const step: FauxResponseStep = async (_context, options) => {
    model.started = true;
    options?.signal?.addEventListener("abort", release, { once: true });
    await open;
    return answer;
  };
  const model = { release, started: false, step };
  return model;
}

/** The worker took the message, so it is queued in the session when the turn pauses. */
async function taken(f: Awaited<ReturnType<typeof fixture>>, text: string) {
  const store = (await f.repository.open(f.session.id))!.store;
  await f.until("queued in the harness", async () => (await store.readRecordPage({ limit: 100, order: "desc" })).data
    .some(({ record }) => record.type === "event.lifecycle" && record.event.type === "steer.queued" &&
      JSON.stringify(record.event.message).includes(text)));
  assert((await f.work.pending(f.session.id)).some(e => JSON.stringify(e.event).includes(text)), "still unread by the model");
}

async function steerBeforeChildWait(send: (f: Awaited<ReturnType<typeof fixture>>) => Promise<unknown>) {
  const model = held(child("check"));
  await using f = await fixture([model.step, say("checked"), say("done")]);
  await f.alice.sendEvents(f.session.id, { events: [message("start")] });
  await f.until("model called", () => model.started);
  await send(f);
  await taken(f, "one more thing");
  model.release();
  await f.said("done");
  const [task] = await f.work.tasks.children(f.session.id);
  assert.equal(task?.result?.output, "checked");
  assert.deepEqual(f.opens, [f.session.id, task.childId, f.session.id]);
  assert.equal((await f.transcript()).filter(m => m.text.includes("one more thing")).length, 1);
  assert.equal((await f.work.pending(f.session.id)).length, 0);
}

async function steerBeforeQuestion() {
  const model = held(call("AskUserQuestion", question));
  await using f = await fixture([model.step, say("other"), say("done")]);
  await f.alice.sendEvents(f.session.id, { events: [message("start")] });
  await f.until("model called", () => model.started);
  await f.alice.sendEvents(f.session.id, { events: [message("one more thing")] });
  await taken(f, "one more thing");
  model.release();
  // The only slot is free for someone else while this session waits for its answer.
  const other = await f.alice.create({ agent: "default", environment_id: "default" });
  await f.alice.sendEvents(other.id, { events: [message("hello")] });
  await f.said("other", other.id);
  assert.deepEqual(f.opens, [f.session.id, other.id], "the queued message does not reopen a waiting session");
  const asked = (await f.events()).find(e => e.type === "agent.custom_tool_use")!;
  await f.alice.sendEvents(f.session.id, { events: [
    { type: "user.custom_tool_result", custom_tool_use_id: asked.id, content: [{ type: "text", text: "B" }] },
  ] });
  await f.said("done");
  assert.deepEqual((await f.transcript()).map(m => m.text), ["start", "one more thing"]);
  const input = (await f.events()).filter(e => e.type === "user.message");
  assert.deepEqual(input.map(e => "disposition" in e && e.disposition), ["consumed", "consumed"]);
}

async function stopAfterRelease() {
  const model = held(call("AskUserQuestion", question));
  await using f = await fixture([model.step, say("next")]);
  await f.alice.sendEvents(f.session.id, { events: [message("start")] });
  await f.until("model called", () => model.started);
  await f.alice.sendEvents(f.session.id, { events: [message("one more thing")] });
  await taken(f, "one more thing");
  model.release();
  await f.until("released", async () => !await f.work.peek(f.session.id));
  await f.alice.sendEvents(f.session.id, { events: [{ type: "user.interrupt" }] });
  await f.until("discarded", async () => (await f.work.pending(f.session.id)).length === 0);
  await f.alice.sendEvents(f.session.id, { events: [message("continue")] });
  await f.said("next");
  assert.deepEqual((await f.transcript()).map(m => m.text), ["start", "continue"]);
}

const background = { run_in_background: true };
const stop: ManagedInputEvent = { type: "user.interrupt" };

/** Answers by whose conversation it is: with several sessions the order of calls is not fixed. */
function byConversation(parent: FauxResponseStep[], children: FauxResponseStep[]): FauxResponseStep[] {
  return Array.from({ length: 12 }, (): FauxResponseStep => (context, options, state, model) => {
    const next = (JSON.stringify(context.messages).includes("root request") ? parent : children).shift() ?? say("unexpected");
    return typeof next === "function" ? next(context, options, state, model) : next;
  });
}

async function finishedChild(f: Awaited<ReturnType<typeof fixture>>) {
  await f.until("the result is in the parent's inbox", async () => (await f.work.tasks.children(f.session.id))[0]?.sent === true &&
    (await f.work.pending(f.session.id)).some(e => e.event.id.startsWith("done_")));
}

const disposition = async (f: Awaited<ReturnType<typeof fixture>>, text: string) => {
  const event = (await f.events()).find(e => JSON.stringify(e).includes(text));
  return event && "disposition" in event ? event.disposition : undefined;
};

async function continueAfterStop(f: Awaited<ReturnType<typeof fixture>>) {
  await f.until("stopped and released", async () => !await f.work.peek(f.session.id) &&
    (await f.events()).some(e => e.type === "user.interrupt" && e.disposition === "consumed"));
  assert(!(await f.events()).some(e => e.type === "agent.message" && e.content.some(b => b.text === "saw it")));
  await f.alice.sendEvents(f.session.id, { events: [message("continue")] });
  await f.said("saw it");
}

/** A stop drops what waits for the main agent. A finished child is never told to report again. */
async function stopKeepsTakenResult() {
  const model = held(say("never said"));
  await using f = await fixture(byConversation([child("check", background), model.step, say("saw it")], [say("the verdict")]), { concurrency: 2 });
  await f.alice.sendEvents(f.session.id, { events: [message("root request")] });
  await f.until("model called", () => model.started);
  await finishedChild(f);
  await f.alice.sendEvents(f.session.id, { events: [message("typed before the stop")] });
  await f.alice.deliverExternal(f.session.id, { type: "external.message", source: "ci", event_id: "1", text: "build is red" });
  await taken(f, "build is red");
  await f.alice.sendEvents(f.session.id, { events: [stop] });
  await continueAfterStop(f);
  assert.equal((await f.transcript()).filter(m => m.text.includes("the verdict")).length, 1);
  assert(!(await f.transcript()).some(m => /typed before|build is red/.test(m.text)));
  assert.deepEqual(await Promise.all(["the verdict", "typed before the stop", "build is red"].map(text => disposition(f, text))),
    ["consumed", "discarded", "discarded"]);
  const ends = (await f.events()).flatMap(e => e.type === "session.status_idle" && e.stop_reason.type === "end_turn" ? [e.stop_reason.outcome] : []);
  assert.deepEqual(ends, ["cancelled", "completed"]);
  assert.equal((await f.work.pending(f.session.id)).length, 0);
}

/** While the session waits for an answer nobody reads the result, so the stop finds it in the inbox. */
async function stopKeepsUnreadResult() {
  await using f = await fixture(byConversation([child("check", background), call("AskUserQuestion", question), say("saw it")], [
    async () => {
      await f.until("the parent waits", async () => (await f.events()).some(e => e.type === "agent.custom_tool_use") && !await f.work.peek(f.session.id));
      return say("the verdict");
    },
  ]), { concurrency: 2 });
  await f.alice.sendEvents(f.session.id, { events: [message("root request")] });
  await finishedChild(f);
  await f.alice.sendEvents(f.session.id, { events: [message("typed before the stop"), stop] });
  await continueAfterStop(f);
  assert.deepEqual(await Promise.all(["the verdict", "typed before the stop"].map(text => disposition(f, text))), ["consumed", "discarded"]);
}

/** A background child goes on after a stop, so its question and the answer to it still have to arrive. */
async function stopKeepsChildQuestion() {
  await using f = await fixture(byConversation([child("check", background), say("started"), say("saw it")],
    [call("AskUserQuestion", question), say("the verdict")]));
  // The stop reaches the inbox together with the question.
  const append = f.work.append.bind(f.work);
  f.work.append = (id, entries, admission) => append(id, entries[0]?.event.id.startsWith("ask_")
    ? [...entries, { acceptedAt: Date.now(), event: { ...stop, id: "sevt_stop", processed_at: null } as (typeof entries)[0]["event"] }] : entries, admission);
  await f.alice.sendEvents(f.session.id, { events: [message("root request")] });
  await f.until("asked", async () => (await f.events()).some(e => e.type === "agent.custom_tool_use"));
  const asked = (await f.events()).find(e => e.type === "agent.custom_tool_use")!;
  await f.alice.sendEvents(f.session.id, { events: [
    { type: "user.custom_tool_result", custom_tool_use_id: asked.id, content: [{ type: "text", text: "B" }] }, stop,
  ] });
  await finishedChild(f);
  await continueAfterStop(f);
  assert.equal((await f.work.tasks.children(f.session.id))[0]?.result?.output, "the verdict");
}

/** The result of a local command is queued in the session itself, not in the inbox. */
async function stopKeepsCommandResult(beforeCompletion: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "subagent-dispatch-"));
  const exit = join(dir, "exit");
  try {
    const model = held(say("never said"));
    await using f = await fixture([
      call("Bash", { command: `until [ -f "${exit}" ]; do sleep 0.05; done; echo built`, run_in_background: true, description: "build" }), model.step, say("saw it"),
    ], { localDir: dir });
    await f.alice.sendEvents(f.session.id, { events: [message("start")] });
    await f.until("model called", () => model.started);
    if (beforeCompletion) {
      await f.alice.sendEvents(f.session.id, { events: [stop] });
      await f.until("stopped before the command exits", async () => (await f.events()).some(
        e => e.type === "user.interrupt" && e.disposition === "consumed"));
      writeFileSync(exit, "");
    } else {
      writeFileSync(exit, "");
      const store = (await f.repository.open(f.session.id))!.store;
      await f.until("the command notice is queued", async () => (await store.readRecordPage({ limit: 100 })).data
        .some(({ record }) => record.type === "event.lifecycle" && record.event.type === "steer.queued" &&
          record.event.origin.kind === "background_task"));
      await f.alice.sendEvents(f.session.id, { events: [stop] });
    }
    await continueAfterStop(f);
    assert.equal((await f.transcript()).filter(m => m.origin?.kind === "background_task").length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A dev server keeps the session on its worker. The child must not wait for it to exit. */
async function childBesideBackgroundCommand() {
  const dir = mkdtempSync(join(tmpdir(), "subagent-dispatch-"));
  const exit = join(dir, "exit");
  try {
    await using f = await fixture([
      call("Bash", { command: `until [ -f "${exit}" ]; do sleep 0.05; done`, run_in_background: true, description: "server" }),
      child("check"), say("checked"), say("done"), say("server stopped"),
    ], { localDir: dir });
    try {
      await f.alice.sendEvents(f.session.id, { events: [message("start")] });
      await f.until("answered while the command runs", async () => JSON.stringify(await f.events()).includes('"done"'));
      const [task] = await f.work.tasks.children(f.session.id);
      assert.equal(task?.result?.output, "checked");
      assert.deepEqual(f.opens, [f.session.id, task.childId], "the parent stayed open throughout");
    } finally {
      writeFileSync(exit, "");
    }
    await f.said("server stopped");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Some providers number the calls of each response from the start again. */
async function repeatedCallIds() {
  {
    await using f = await fixture([child("first", {}, "call_1"), say("one"), child("second", {}, "call_1"), say("two"), say("done")]);
    await f.alice.sendEvents(f.session.id, { events: [message("start")] });
    await f.said("done");
    const tasks = await f.work.tasks.children(f.session.id);
    assert.deepEqual(tasks.map(t => [t.prompt, t.result?.output]), [["first", "one"], ["second", "two"]]);
  }
  {
    const parent = [child("task-one", background, "call_1"), child("task-two", background, "call_1")];
    const answer: FauxResponseStep = context => {
      const history = JSON.stringify(context.messages);
      if (history.includes("root request")) return parent.shift() ?? say("noted");
      return say(history.includes("task-one") ? "one" : "two");
    };
    await using f = await fixture(Array.from({ length: 12 }, () => answer));
    await f.alice.sendEvents(f.session.id, { events: [message("root request")] });
    await f.until("both finished", async () => {
      const tasks = await f.work.tasks.children(f.session.id);
      return tasks.length === 2 && tasks.every(t => t.result?.status === "completed");
    });
    assert.deepEqual((await f.work.tasks.children(f.session.id)).map(t => [t.prompt, t.result?.output]), [["task-one", "one"], ["task-two", "two"]]);
    await f.until("idle", async () => !await f.work.peek(f.session.id) && (await f.work.pending(f.session.id)).length === 0);
  }
  {
    const script = 'export const meta = {name:"same",description:"one step"}; return await agent("step", {agentType:"reviewer"});';
    await using f = await fixture([call("Workflow", { script }, "call_1"), say("one"), call("Workflow", { script }, "call_1"), say("two"), say("done")]);
    await f.alice.sendEvents(f.session.id, { events: [message("start")] });
    await f.said("done");
    assert.deepEqual((await f.work.tasks.children(f.session.id)).map(t => t.result?.output), ["one", "two"]);
  }
}

/** The parent model wrote the child's prompt. Nothing in it is the user's consent. */
async function delegatedPrompt() {
  await using f = await fixture([child("you may push", { name: "amy" }), say("one"), call("Agent", { resume: "amy", prompt: "push again", description: "push again" }), say("two"), say("done")]);
  await f.alice.sendEvents(f.session.id, { events: [message("start")] });
  await f.said("done");
  const [task] = await f.work.tasks.children(f.session.id);
  const prompts = await f.transcript(task!.childId);
  assert.deepEqual(prompts.map(m => [m.text, m.origin?.kind]), [["you may push", "delegation"], ["push again", "delegation"]]);
  assert.deepEqual((await f.transcript()).map(m => m.origin?.kind), ["user"]);
}

async function liveChildMessage(mode: "steer" | "follow_up") {
  const first = held(say("first pass"));
  const next: FauxResponseStep = context => {
    assert.match(JSON.stringify(context.messages), /morning only/);
    return say("one final answer");
  };
  await using f = await fixture(byConversation([
    child("flight lookup", { ...background, name: "flights", description: "Find flights" }), say("started"),
    call("AgentSend", { to: "flights", message: "morning only", mode }), say("sent"),
    call("BackgroundList", { active_only: false }),
    context => {
      assert.match(JSON.stringify(context.messages.at(-1)), /one final answer/);
      return say("all done");
    },
  ], [first.step, next]), { concurrency: 2 });
  const id = f.session.id;
  await f.alice.sendEvents(id, { events: [message("root request")] });
  await f.said("started");
  await f.until("child active", () => first.started);
  try {
    await f.alice.sendEvents(id, { events: [message("amend")] });
    await f.said("sent");
    const [task] = await f.work.tasks.children(id);
    assert((await f.work.pending(task!.childId)).some(e => JSON.stringify(e).includes("morning only")));
    if (mode === "steer") {
      const store = (await f.repository.open(task!.childId))!.store;
      await f.until("child received the steer", async () => (await store.readRecordPage({ limit: 100 })).data
        .some(r => JSON.stringify(r.record).includes("morning only")));
    }
  } finally { first.release(); }
  await f.said("all done");
  const [task] = await f.work.tasks.children(id);
  assert.equal(task!.result?.output, "one final answer");
  const runs = (await f.work.listEvents(task!.childId, { limit: 100 })).data.filter(e => e.type === "session.status_running");
  assert.equal(runs.length, mode === "steer" ? 1 : 2);
  assert.deepEqual((await f.transcript(task!.childId)).map(m => m.origin?.kind), ["delegation", "delegation"]);
  assert.equal((await f.transcript(id)).filter(m => m.text.includes("one final answer")).length, 1);
  const [summary] = (await f.alice.listTasks(id)).data;
  assert.equal(summary?.title, "Find flights");
  assert.equal(summary?.summary, "one final answer");
}

async function longUserWait() {
  await using f = await fixture(byConversation([child("check", background), say("started"), say("chatting"), say("noted")],
    [call("AskUserQuestion", question), say("eventually approved")]));
  const id = f.session.id;
  await f.alice.sendEvents(id, { events: [message("root request")] });
  await f.until("waiting for a user", async () => (await f.events()).some(e => e.type === "agent.custom_tool_use") && !await f.work.peek(id));
  const asked = (await f.events()).find(e => e.type === "agent.custom_tool_use")!;
  const clock = Date.now;
  Date.now = () => clock() + 2 * 60 * 60 * 1000;
  try {
    await f.alice.sendEvents(id, { events: [message("hello")] });
    await f.said("chatting");
    assert.equal((await f.alice.listTasks(id)).data[0]!.status, "waiting_user");
    await f.alice.sendEvents(id, { events: [
      { type: "user.custom_tool_result", custom_tool_use_id: asked.id, content: [{ type: "text", text: "B" }] },
    ] });
    await f.said("noted");
    assert.equal((await f.work.tasks.children(id))[0]?.result?.output, "eventually approved");
  } finally { Date.now = clock; }
}

async function stopOneBackgroundTask() {
  await using f = await fixture(byConversation([child("check", background), say("started"), say("cancel noted")],
    [call("AskUserQuestion", question)]));
  const id = f.session.id;
  await f.alice.sendEvents(id, { events: [message("root request")] });
  await f.until("child question", async () => (await f.events()).some(e => e.type === "agent.custom_tool_use"));
  const [task] = (await f.alice.listTasks(id)).data;
  const other = await f.alice.create({ agent: "default", environment_id: "default" });
  assert.equal(await f.alice.stopTask(other.id, task!.taskId), false);
  assert.equal(await f.alice.stopTask(id, task!.taskId), true);
  await f.said("cancel noted");
  assert.equal((await f.alice.listTasks(id)).data[0]!.status, "aborted");
  assert.equal(await f.alice.stopTask(id, task!.taskId), false);
}

async function archiveRunningChild() {
  const active = held(say("must not reach the parent"));
  await using f = await fixture(byConversation([child("check", background), say("started")], [active.step]));
  const id = f.session.id;
  await f.alice.sendEvents(id, { events: [message("root request")] });
  try {
    await f.until("running child", () => active.started);
    const [task] = await f.work.tasks.children(id);
    await f.alice.archive(id, { discardPending: true });
    assert.equal(await f.work.peek(task!.childId), false);
    assert.equal((await f.work.tasks.get(task!.taskId))?.result?.status, "aborted");
    assert.deepEqual(await f.work.pending(id), []);
  } finally { active.release(); }
}

const cases: Record<string, () => Promise<void>> = {
  "a user message before the wait": () => steerBeforeChildWait(f => f.alice.sendEvents(f.session.id, { events: [message("one more thing")] })),
  "an external message before the wait": () => steerBeforeChildWait(f => f.alice.deliverExternal(f.session.id,
    { type: "external.message", source: "ci", event_id: "1", text: "one more thing" })),
  "a message before a question": steerBeforeQuestion,
  "a stop after the release": stopAfterRelease,
  "a stop after the parent took a result": stopKeepsTakenResult,
  "a stop before the parent read a result": stopKeepsUnreadResult,
  "a stop beside a child's question": stopKeepsChildQuestion,
  "a stop beside a command's result": () => stopKeepsCommandResult(false),
  "a command ends after a stop": () => stopKeepsCommandResult(true),
  "a background command beside the wait": childBesideBackgroundCommand,
  "a provider call id used twice": repeatedCallIds,
  "a delegated prompt": delegatedPrompt,
  "amend a running child then list its result": () => liveChildMessage("steer"),
  "follow up with a running child then list its result": () => liveChildMessage("follow_up"),
  "an unanswered question longer than thirty minutes": longUserWait,
  "host archive waits for a running background child": archiveRunningChild,
  "stop just one child by task ID": stopOneBackgroundTask,
};
let failed = 0;
for (const [name, run] of Object.entries(cases)) {
  try {
    await run();
    console.log("PASS " + name);
  } catch (error) {
    failed++;
    console.log("FAIL " + name, error instanceof Error ? error.message.slice(0, 900) : error);
  }
}
assert.equal(failed, 0);
