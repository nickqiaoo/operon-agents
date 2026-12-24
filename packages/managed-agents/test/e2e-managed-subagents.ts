import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { Agent, createServerHarness } from "operon-agents";
import { askUserQuestionTool, MemorySessionRepository } from "operon-agents/advanced";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "./faux.ts";
import { SessionService } from "../src/server/session-service.ts";
import { SessionWorker } from "../src/server/session-worker.ts";
import { MemoryManagedSessionStore } from "../src/server/metadata.ts";
import { MemorySessionWork } from "../src/server/work-memory.ts";

const faux = registerFauxProvider();
const repository = new MemorySessionRepository();
const work = new MemorySessionWork();
const metadataStore = new MemoryManagedSessionStore();
const service = new SessionService({ metadataStore, work });
const alice = service.asUser("alice");
const session = await alice.create({ agent: "default", environment_id: "default" });
let rootId = session.id;
const harness = await createServerHarness({
  infrastructure: () => ({ sessionRepository: repository }),
  ...faux.harnessModel(),
  config: { defaults: { ...faux.harnessModel().config.defaults, permission: { mode: "workspace" }, subagents: { workflowTool: true } } },
});
const errors: unknown[] = [];
const finishFailure = new Error("injected task result write failure");
let retries = 0;
const opens: string[] = [];
const worker = new SessionWorker({
  harness, metadataStore, work, concurrency: 1,
  environments: { resolve: (_, ctx) => {
    assert.equal(ctx.userId, "alice");
    if (ctx.sessionId !== rootId) {
      assert.equal(ctx.subagent?.rootSessionId, rootId);
      assert.equal(ctx.subagent?.parentSessionId, rootId);
    }
    opens.push(ctx.sessionId);
    return { workDir: "/" };
  } },
  agents: { resolve: () => ({ bindings: {
    agent: new Agent({ name: "main", model: faux.harnessModel().config.defaults.model, subagents: [new Agent({ name: "reviewer", tools: [askUserQuestionTool] })] }),
  } }) },
  claimIntervalMs: 10, inputPollIntervalMs: 15, renewIntervalMs: 100,
  onError(error) {
    if (error === finishFailure) retries++;
    else errors.push(error);
  },
});
const say = (text: string) => fauxAssistantMessage(text, { stopReason: "stop" });
const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
async function run(reply: string) {
  await alice.sendEvents(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: reply }] }] });
  for (let i = 0; i < 250; i++) {
    if (errors.length) throw errors[0];
    const { data } = await alice.listEvents(session.id, { limit: 200 });
    assert(!data.some(e => e.type === "agent.custom_tool_use" || e.type === "session.status_idle" && e.stop_reason.type === "requires_action"));
    if (data.some(e => e.type === "agent.message" && e.content.some(b => b.text === reply)) && !await work.peek(session.id)) return;
    await sleep(15);
  }
  assert.fail(JSON.stringify({ opens, tasks: await work.tasks.children(session.id), events: (await alice.listEvents(session.id)).data.slice(-10) }));
}
try {
  worker.start();
  faux.setResponses([call("Agent", { name: "amy", subagent_type: "reviewer", prompt: "check", description: "review" }), say("checked"), say("finished")]);
  await run("finished");
  const [task] = await work.tasks.children(session.id);
  assert(task);
  assert.deepEqual(opens, [session.id, task.childId, session.id]);
  assert.equal(task.result?.output, "checked");
  assert.equal(task.result?.executionUsage?.modelCalls, 1);
  const log = await alice.listEvents(session.id);
  const uses = log.data.filter(e => e.type === "agent.tool_use");
  assert.equal(uses.length, 1);
  assert(log.data.some(e => e.type === "agent.tool_result" && e.tool_use_id === uses[0]!.id));
  assert.equal((await alice.list()).data.length, 1);
  await assert.rejects(alice.retrieve(task.childId));
  // Fail after the child's second run was persisted but before publishing its result.
  // The next lease must recover this run's cost without charging the first run again.
  const finish = work.tasks.finish.bind(work.tasks);
  work.tasks.finish = async (...args) => {
    if (args[1].output === "again" && retries === 0) throw finishFailure;
    return finish(...args);
  };
  faux.setResponses([call("Agent", { resume: "amy", prompt: "next", description: "review again" }), say("again"), say("continued")]);
  await run("continued");
  work.tasks.finish = finish;
  assert.equal(retries, 1);
  const resumed = (await work.tasks.children(session.id)).at(-1);
  assert.equal(resumed?.childId, task.childId);
  assert.equal(resumed?.result?.output, "again");
  assert.equal(resumed?.result?.executionUsage?.modelCalls, 1);
  faux.setResponses([call("agent_reviewer", { input: "review" }), say("static"), say("delegated")]);
  await run("delegated");
  faux.setResponses([call("Agent", { subagent_type: "reviewer", prompt: "task", description: "review", run_in_background: true }), say("queued"), say("background"), say("notified")]);
  await run("notified");
  const tasks = await work.tasks.children(session.id);
  assert.equal(tasks.length, 4);
  assert.equal(tasks.at(-1)?.result?.output, "background");
  assert.equal(tasks.at(-1)?.background, true);
  assert.equal((await work.pending(session.id)).length, 0);
  faux.setResponses([call("Workflow", { script: 'export const meta = {name:"test",description:"two steps"}; const a = await agent("one", {agentType:"reviewer"}); return await agent(a, {agentType:"reviewer"});' }),
    say("first step"), say("second step"), say("workflow finished")]);
  await run("workflow finished");
  const steps = (await work.tasks.children(session.id)).slice(4);
  assert.deepEqual(steps.map(step => step.prompt), ["one", "first step"]);
  assert.equal(steps[1]?.result?.output, "second step");
  faux.setResponses([fauxAssistantMessage(["left", "right"].map(prompt =>
    fauxToolCall("Agent", { prompt, description: prompt, subagent_type: "reviewer" })), { stopReason: "toolUse" }),
    say("left result"), say("right result"), say("joined")]);
  await run("joined");
  assert.deepEqual((await work.tasks.children(session.id)).slice(-2).map(t => t.result?.output), ["left result", "right result"]);
  faux.setResponses([call("agent_reviewer", { input: "ask" }),
    call("AskUserQuestion", { questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }] }),
    say("child answered"), say("parent answered")]);
  await alice.sendEvents(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "need input" }] }] });
  let answered = false;
  let complete = false;
  for (let i = 0; i < 300; i++) {
    if (errors.length) throw errors[0];
    const { data } = await alice.listEvents(session.id, { limit: 200 });
    const question = data.find(e => e.type === "agent.custom_tool_use" && e.name === "AskUserQuestion");
    if (question && !answered) {
      assert(question.id.startsWith("sevt_child_"));
      await alice.sendEvents(session.id, { events: [{ type: "user.custom_tool_result", custom_tool_use_id: question.id,
        content: [{ type: "text", text: "B" }] }] });
      answered = true;
    }
    complete = data.some(e => e.type === "agent.message" && e.content.some(b => b.text === "parent answered"));
    if (complete && !await work.peek(session.id)) break;
    await sleep(15);
  }
  assert(complete && answered);
  const first = await alice.listTasks(session.id, { limit: 2 });
  const rest = await alice.listTasks(session.id, { page: first.next_page! });
  assert.equal(new Set([...first.data, ...rest.data].map(t => t.taskId)).size, 9);
  await assert.rejects(service.asUser("bob").listTasks(session.id));
  assert(!("prompt" in first.data[0]!));
  async function until(check: () => Promise<boolean>) {
    for (let i = 0; i < 300; i++) {
      if (errors.length) throw errors[0];
      if (await check()) return;
      await sleep(15);
    }
    assert.fail(String(check));
  }
  const send = (text: string) => alice.sendEvents(session.id, { events: [{ type: "user.message", content: [{ type: "text", text }] }] });
  const question = call("AskUserQuestion", { questions: [{ question: "Stale?", options: [{ label: "A" }, { label: "B" }] }] });
  faux.setResponses([call("Agent", { name: "bob", subagent_type: "reviewer", prompt: "ask", description: "review" }), question]);
  await send("ask then stop");
  await until(async () => {
    const event = await work.latestStatus(session.id);
    return event?.type === "session.status_idle" && event.stop_reason.type === "requires_action" && !await work.peek(session.id);
  });
  await alice.sendEvents(session.id, { events: [{ type: "user.interrupt" }] });
  await until(async () => (await work.tasks.previous(session.id, "bob"))?.result?.status === "aborted");
  const cancelled = await work.tasks.previous(session.id, "bob");
  const handle = await repository.open(cancelled!.childId);
  assert.equal(await handle!.store.getState("interrupt"), null);
  faux.setResponses([call("Agent", { resume: "bob", prompt: "different", description: "new work" }), say("fresh"), say("finished again")]);
  await send("try again");
  await until(async () => (await work.tasks.previous(session.id, "bob"))?.result?.output === "fresh" &&
    (await alice.listEvents(session.id, { limit: 500 })).data.some(e => e.type === "agent.message" && e.content[0]?.text === "finished again"));
  // Archive a real suspended background child. The worker may settle its
  // quota and mailbox, but the terminal root must never run a model again.
  faux.setResponses([call("Agent", { name: "late", subagent_type: "reviewer",
    prompt: "wait", description: "wait for input", run_in_background: true }), say("queued"), question]);
  await send("archive while waiting");
  await until(async () => {
    const task = await work.tasks.previous(session.id, "late");
    const last = await work.latestStatus(session.id);
    return !!task && !task.result && last?.type === "session.status_idle" &&
      last.stop_reason.type === "requires_action" && !await work.peek(session.id);
  });
  await alice.archive(session.id);
  const beforeArchive = opens.length;
  await until(async () => (await work.tasks.previous(session.id, "late"))?.result?.status === "aborted");
  assert.equal(opens.length, beforeArchive);
  assert.equal((await alice.retrieve(session.id)).status, "terminated");
  const children = new Set((await work.tasks.children(session.id)).map(t => t.childId));
  await alice.delete(session.id);
  for (let i = 0; i < 200 && !(await repository.get(session.id))?.deletedAt; i++) await sleep(10);
  assert.deepEqual(errors, []);
  assert((await repository.get(session.id))?.deletedAt);
  for (const child of children) assert((await repository.get(child))?.deletedAt);
  assert.deepEqual(new Set(await work.tasks.childIds(session.id)), children);
  assert.equal((await work.tasks.previous(session.id, "late"))?.result?.status, "aborted");
  assert((await work.listEvents(session.id, { limit: 1 })).data.length);

  // Delete directly while a background child is waiting for a reply.
  rootId = (await alice.create({ agent: "default", environment_id: "default" })).id;
  faux.setResponses([call("Agent", { name: "waiting", subagent_type: "reviewer",
    prompt: "ask", description: "wait", run_in_background: true }), say("queued"), question]);
  await alice.sendEvents(rootId, { events: [{ type: "user.message", content: [{ type: "text", text: "ask" }] }] });
  await until(async () => {
    const status = await work.latestStatus(rootId);
    return status?.type === "session.status_idle" && status.stop_reason.type === "requires_action" && !await work.peek(rootId);
  });
  const waiting = (await work.tasks.previous(rootId, "waiting"))!;
  assert(!waiting.result);
  const beforeDelete = opens.length;
  await alice.delete(rootId);
  await until(async () => !!(await repository.get(rootId))?.deletedAt);
  assert.equal(opens.length, beforeDelete);
  assert((await repository.get(waiting.childId))?.deletedAt);
  const retained = await work.tasks.get(waiting.taskId);
  assert.equal(retained?.result?.status, "aborted");
  assert(retained?.sent);
  assert.equal((await work.pending(waiting.childId)).length, 0);
  const archived = await alice.create({ agent: "default", environment_id: "default" });
  await alice.archive(archived.id);
  await work.append(archived.id, [{ acceptedAt: Date.now(), event: {
    type: "external.message", source: "subagent", id: "done_late", event_id: "late", text: "result", processed_at: null,
  } }]);
  await until(async () => !(await work.pending(archived.id)).length && !await work.peek(archived.id));
  assert(!opens.includes(archived.id));
  assert.equal(await work.latestStatus(archived.id), undefined);
  assert.equal((await alice.retrieve(archived.id)).status, "terminated");
  console.log("PASS managed dispatch, resume, background, workflow, parallel results, user input and deletion at concurrency=1");
} finally {
  await worker.stop();
  faux.unregister();
}

