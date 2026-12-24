import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { database } from "../server/database.ts";
import { schema } from "../server/data.ts";
import type { Project, Start } from "../server/data.ts";
import { demoModel } from "../server/demo.ts";
import { changesOverview, overview } from "../server/overview.ts";
import type { Overview } from "../server/overview.ts";
import { service } from "../server/service.ts";
import { Threads } from "../server/threads.ts";

const account = "alice";
const token = "test-account";
const users = [{ userId: account, token }, { userId: "bob", token: "other" }];
const brief = { name: "Login", goal: "One-time codes", rules: "Review every change" };
const input: Start = { title: "Test plan", prompt: "Review test cases." };
const pool = await database(schema, process.env.PROJECT_TEST_PG_URL);
let server = await service(pool, users);

async function api(path: string, data?: object, key = token) {
  return server.app.request("/api/projects" + path, {
    method: data ? "POST" : "GET",
    headers: { authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: data ? JSON.stringify(data) : undefined,
  });
}

async function ok<T>(path: string, data?: object) {
  const res = await api(path, data);
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body as T;
}

async function waitFor<T>(name: string, probe: () => Promise<T | undefined>) {
  for (let i = 0; i < 1200; i++) {
    const result = await probe();
    if (result !== undefined) return result;
    await delay(50);
  }
  assert.fail("Timeout waiting for " + name);
}

async function workflow() {
  const project = await ok<Project>("", brief);
  const path = "/" + project.id;
  const send = (action: string, args = {}) => ok(path, { action, key: randomUUID(), ...args });
  const snapshot = () => ok<Overview>(path);
  const watch = async () => {
    const response = await api(path + "/live");
    assert.match(response.headers.get("content-type")!, /event-stream/);
    const reader = response.body!.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /refresh/);
    return reader;
  };
  assert.equal((await api(path, undefined, "unknown")).status, 401);
  assert.equal((await ok<{ userId: string }>("")).userId, account);
  assert.equal((await api(path, undefined, "other")).status, 404);
  assert.equal((await api(path + "/live", undefined, "other")).status, 404);
  assert.equal((await api(path, { action: "start", ...input, key: randomUUID(), session_id: project.main_id })).status, 400);
  assert.equal((await api(path, { action: "start", ...input, key: randomUUID(), userId: "bob" })).status, 400);
  assert.equal((await api(path, { action: "start", ...input, key: randomUUID(), type: "admin" })).status, 400);
  assert.equal((await api(path, { action: "chat", thread: null, text: "Hello", key: randomUUID(), mode: "later" })).status, 400);
  assert.equal(changesOverview({ type: "event_start", event: { id: "preview", type: "agent.message" } }), false);
  assert.equal(changesOverview({
    type: "event_delta", event_id: "preview",
    delta: { type: "content_delta", index: 0, content: { type: "text", text: "fragment" } },
  }), false);
  assert.equal(changesOverview({ type: "agent.message", id: "preview", processed_at: null, content: [{ type: "text", text: "full" }] }), true);
  const live = await watch();
  await send("chat", { thread: null, text: "Change login to OTP and add tests", mode: "follow_up" });
  await live.read();
  const both = await waitFor("two threads", async () => {
    const state = await snapshot();
    assert(!state.main.lastError, state.main.lastError);
    if (state.threads.length === 2 && state.threads.every(t => t.firstMessageId)) return state;
  });
  const login = both.threads.find(t => t.title === "OTP login")!;
  assert.equal(login.messages[0]?.author, "Coordinator");
  assert.match(login.messages[0]!.text, /may publish directly/);
  await send("chat", { thread: login.id, text: "Error codes must be strings." });
  await live.cancel();
  const pending = await waitFor("approval after disconnect", async () => {
    const state = await snapshot();
    const issue = state.threads.find(t => t.id === login.id)!;
    assert(!issue.lastError, issue.lastError);
    if (issue.approvals.length) return issue.approvals[0]!;
  });
  assert.equal(pending.title, "Simulate publishing");
  assert.match(pending.detail, /^Implement OTP login/);
  const resumed = await watch();
  assert.equal((await snapshot()).threads.find(t => t.id === login.id)!.approvals[0]!.id, pending.id);
  const approve = { action: "approve", thread: login.id, target: pending.id, allow: true, key: randomUUID() };
  assert.equal((await api(path, approve, "other")).status, 404);
  const foreign = await server.byUserId.get("bob")!.create(brief);
  assert.equal((await api("/" + foreign.id, approve, "other")).status, 404);
  await resumed.cancel();
  await ok(path, approve);
  const reported = await waitFor("automatic reports", async () => {
    const state = await snapshot();
    if (state.threads.every(t => t.report?.status === "completed") &&
      state.main.status === "idle" && state.main.messages.at(-1)?.text.includes("strings")) return state;
  });
  for (const thread of reported.threads) {
    assert.equal(thread.report?.status, "completed");
    assert.deepEqual(thread.report.handled, [thread.firstMessageId]);
    assert(Date.parse(thread.updatedAt) >= Date.parse(thread.messages[0]!.at!));
  }
  const messages = reported.main.messages;
  assert.match(messages[1]!.text, /split implementation/);
  assert.deepEqual(messages.filter(m => m.action).map(m => [m.action, m.threadId]),
    reported.threads.map(t => ["start", t.id]));
  assert.equal(messages[2]!.action, "start");
  assert.equal(messages[3]!.action, "start");
  assert(messages.every(m => m.at && Number.isFinite(Date.parse(m.at))));
  assert.deepEqual(reported.threads.find(t => t.id === login.id)!.report?.userMessages, ["Error codes must be strings."]);
  assert.match(reported.main.messages.at(-1)!.text, /Simulated publication: Implement OTP login/);
  assert.match(reported.main.messages.at(-1)!.text, /strings/);
  assert.match(reported.main.messages.at(-1)!.text, /expired codes/);
  const sessions = server.byUserId.get(account)!.sessions;
  const mainEvents = (await sessions.listEvents(project.main_id)).data;
  assert.equal(mainEvents.find(e => e.type === "user.message")?.mode, "follow_up");
  const loginEvents = (await sessions.listEvents(login.sessionId!)).data;
  assert.equal(loginEvents.filter(e => e.type === "user.message").find(e => !e.delegation)?.mode, "steer");
  const reports = mainEvents.filter(e => e.type === "external.message" && e.source === "session.report");
  assert.deepEqual(reports.map(r => r.id).sort(), reported.threads.map(t => t.report!.id).sort());
  await server.close();
  server = await service(pool, users);
  await send("chat", { thread: login.id, text: "Add one more validation." });
  const updated = await waitFor("resume the same thread", async () => {
    const state = await snapshot();
    const t = state.threads.find(t => t.id === login.id)!;
    if (t.report?.userMessages.includes("Add one more validation.")) return state;
  });
  assert.match(updated.threads.find(t => t.id === login.id)!.report!.text, /Continuing.*strings/);
  assert.equal(updated.main.messages.length, reported.main.messages.length);
  for (const text of ["Check empty codes", "Keep the string format"]) {
    await send("chat", { thread: login.id, text });
    await waitFor("private follow-up", async () => {
      const state = await snapshot();
      if (state.threads.find(t => t.id === login.id)?.report?.userMessages.includes(text)) {
        assert.deepEqual(state.main.messages, reported.main.messages);
        return true;
      }
    });
  }
  await ok(path, { action: "archive" });
  assert.equal((await snapshot()).project.status, "archived");
  assert.equal((await api(path, { action: "chat", text: "again", key: randomUUID(), thread: null })).status, 409);
  console.log("PASS independent threads, approvals, reconnect, reports, restart and user isolation");
}

async function directStart() {
  const project = await ok<Project>("", brief);
  const path = "/" + project.id;
  const create = { action: "start", title: "Change", key: randomUUID(), prompt: "Change login." };
  const started = await ok<{ thread_id: string }>(path, create);
  assert.deepEqual(await ok(path, create), started);
  const waiting = await waitFor("user's thread to ask", async () => {
    const state = await ok<Overview>(path);
    if (state.threads[0]?.approvals.length) return state;
  });
  assert.equal(waiting.threads[0]?.messages[0]?.author, "You");
  assert.deepEqual(waiting.main.messages, []);
  const sessions = server.byUserId.get(account)!.sessions;
  for (let i = 0; i < 3; i++) {
    await sessions.sendEvents(waiting.threads[0]!.sessionId!, {
      events: Array.from({ length: 50 }, (_, j) => ({
        type: "user.message", mode: "follow_up", content: [{ type: "text", text: "Queued " + (50 * i + j) }],
      })),
    });
  }
  const recent = (await ok<Overview>(path)).threads[0]!;
  assert.deepEqual(recent.approvals, waiting.threads[0]!.approvals);
  assert.equal(recent.updatedAt, waiting.threads[0]!.updatedAt);
  assert.equal(recent.messages.length, 100);
  assert.equal(recent.messages.at(-1)?.text, "Queued 149");
  assert(recent.messages.every(m => m.queued));
  const deferred = await ok<{ messageId: string }>(path, {
    action: "chat", thread: started.thread_id, text: "After approval", mode: "follow_up", key: randomUUID(),
  });
  const pending = (await sessions.listEvents(recent.sessionId!, { order: "desc" })).data.find(e => e.id === deferred.messageId);
  assert(pending?.type === "user.message" && pending.mode === "follow_up" && pending.disposition === "pending");
  await ok(path, { action: "archive" });
  const closed = await ok<Overview>(path);
  assert.deepEqual(closed.threads[0]?.approvals, []);
  assert.equal(closed.threads[0]?.status, "terminated");
  console.log("PASS user-created threads, retry, long history, archive during approval");
}

async function retry() {
  const user = server.byUserId.get(account)!;
  const project = await user.create(brief);
  const threads = new Threads(user, project.id);
  const sessions = user.sessions;
  const key = randomUUID();
  const create = sessions.create.bind(sessions);
  sessions.create = async (...args) => {
    await create(...args);
    throw new Error("lost create receipt");
  };
  await assert.rejects(threads.start(input, key), /lost create/);
  sessions.create = create;
  const delegate = sessions.delegate.bind(sessions);
  sessions.delegate = async (...args) => {
    await delegate(...args);
    throw new Error("lost first delivery receipt");
  };
  await assert.rejects(threads.start(input, key), /lost first delivery/);
  sessions.delegate = delegate;
  const slot = (await threads.list())[0]!;
  const unrelated = await sessions.create({
    agent: "project-thread", title: "Other session", environment_id: "project", metadata: { projectSlot: slot.id },
  });
  await server.close();
  server = await service(pool, users);
  const fresh = server.byUserId.get(account)!;
  const resumed = new Threads(fresh, project.id);
  assert((await resumed.get(slot.id)).first_message_id, "Startup should finish the pending thread before any retry");
  const [first, second] = await Promise.all([resumed.start(input, key), resumed.start(input, key)]);
  assert.deepEqual(first, second);
  const list = await resumed.list();
  assert.equal(list.length, 1);
  const thread = list[0]!;
  assert.equal(thread.first_message_id, first.messageId);
  const { data: messages, next_page } = await fresh.sessions.listEvents(thread.session_id!);
  assert.equal(next_page, null);
  assert.equal(messages.filter(e => e.type === "user.message").length, 1);
  assert.equal((await fresh.sessions.list()).data.filter(s => s.title === input.title).length, 1);
  assert.equal((await fresh.sessions.retrieve(unrelated.id)).id, unrelated.id);
  assert.equal((await fresh.project(project.id)).consecutive, 1);
  const followUp = randomUUID();
  const send = fresh.sessions.delegate.bind(fresh.sessions);
  fresh.sessions.delegate = async (...args) => {
    await send(...args);
    throw new Error("lost follow-up receipt");
  };
  await assert.rejects(resumed.send(thread.id, "Also check expiry", followUp), /lost follow-up/);
  fresh.sessions.delegate = send;
  const receipt = await resumed.send(thread.id, "Also check expiry", followUp);
  assert.deepEqual(await resumed.send(thread.id, "Also check expiry", followUp), receipt);
  assert.equal((await fresh.project(project.id)).consecutive, 4);
  assert.equal((await fresh.sessions.listEvents(thread.session_id!)).data.filter(e => e.id === receipt.messageId).length, 1);
  await resumed.archive();
  console.log("PASS concurrent retries, crash before binding, crash after first delivery and startup repair");
}

async function interrupted() {
  await server.close();
  let count = 0;
  const model = demoModel(async ({ messages }, options) => {
    const context = JSON.stringify(messages);
    if (context.includes("session.report")) return fauxAssistantMessage("Coordinator notified");
    if (context.includes("Broken model")) throw new Error("Broken model");
    if (++count === 1) await new Promise<void>(resolve => options?.signal?.addEventListener("abort", () => resolve(), { once: true }));
    return fauxAssistantMessage("Continued");
  });
  server = await service(pool, users, model);
  const user = server.byUserId.get(account)!;
  const project = await user.create(brief);
  const threads = new Threads(user, project.id);
  const state = () => overview(user, project);
  const { thread_id: id, messageId } = await threads.start(input, randomUUID());
  await waitFor("started", async () => count === 1 ? true : undefined);
  const pending = await threads.send(id, "Still needed", randomUUID());
  const extra = await threads.send(id, "Also check expiry", randomUUID());
  await threads.control(id, { type: "user.interrupt" }, randomUUID());
  const stopped = await waitFor("stopped", async () => {
    const snapshot = await state();
    if (snapshot.threads[0]?.report?.status === "stopped") return snapshot;
  });
  assert.deepEqual(stopped.threads[0]?.report?.handled, [messageId]);
  assert.deepEqual(stopped.threads[0]?.report?.pending, [pending.messageId, extra.messageId]);
  assert.deepEqual(stopped.main.messages, []);
  assert.deepEqual(stopped.threads[0]?.messages.filter(m => m.queued).map(m => m.id), [pending.messageId, extra.messageId]);
  await threads.chat(id, "Resume", randomUUID());
  const next = await waitFor("resumed", async () => {
    const snapshot = await state();
    if (snapshot.threads[0]?.report?.status === "completed" && snapshot.main.messages.length === 1) return snapshot;
  });
  assert.deepEqual(next.threads[0]?.report?.handled, [pending.messageId, extra.messageId]);
  assert.equal(next.threads[0]?.messages.filter(m => m.id === extra.messageId && !m.queued).length, 1);
  assert.equal(next.threads[0]?.messages.filter(m => m.id === pending.messageId && !m.queued).length, 1);
  assert.equal(count, 2);
  await threads.send(id, "Broken model", randomUUID());
  const failed = await waitFor("failure notice", async () => {
    const snapshot = await state();
    if (snapshot.threads[0]?.report?.status === "failed" && snapshot.main.messages.length === 2) return snapshot;
  });
  assert.match(failed.threads[0]!.lastError!, /Broken model/);
  assert.match(failed.threads[0]!.report!.error!, /Broken model/);
  await threads.archive();
  console.log("PASS stopped work stays quiet, pending assignments resume once, failures notify the coordinator");
}

async function limitsAndArchive() {
  await server.close();
  let calls = 0;
  let aborted = 0;
  const model = demoModel(async (_, opts) => {
    calls++;
    await new Promise<void>(resolve => opts?.signal?.addEventListener("abort", () => {
      aborted++;
      resolve();
    }, { once: true }));
    return fauxAssistantMessage("late reply");
  });
  server = await service(pool, users, model);
  const user = server.byUserId.get(account)!;
  const one = new Threads(user, (await user.create(brief)).id);
  const key = randomUUID();
  const [first, duplicate] = await Promise.all([one.start(input, key), one.start(input, key)]);
  assert.deepEqual(first, duplicate);
  const id = first.thread_id;
  for (let i = 0; i < 19; i++) await one.send(id, "More " + i, randomUUID());
  await assert.rejects(one.send(id, "Overflow", randomUUID()), /Consecutive delegation limit/);
  await assert.rejects(one.start(input, randomUUID()), /Consecutive delegation limit/);
  assert.deepEqual(await one.start(input, key), first);
  await one.chat(id, "New requirement", randomUUID());
  await one.send(id, "Allowed again", randomUUID());
  await waitFor("active thread", async () => calls === 1 ? true : undefined);
  await one.archive();
  assert.equal(aborted, 1);
  const state = await overview(user, await user.project(one.project));
  assert(state.threads.every(t => t.status === "terminated" && !t.approvals.length && !t.report));
  assert(state.threads.every(t => t.messages.every(m => !m.queued && m.author !== "Agent")));
  assert.equal(state.main.messages.length, 0);
  console.log("PASS consecutive dispatch limit, retries, user reset and active archive");
}

async function autonomousLimit() {
  await server.close();
  let thread: string | undefined;
  let limit = "";
  let runs = 0;
  const model = demoModel(({ messages }) => {
    const coordinator = messages.some(m => m.role === "system" && m.toolsAdded?.some(t => t.name === "project_thread_start"));
    if (!coordinator) return fauxAssistantMessage("Finished review " + ++runs);
    const last = messages.findLast(m => m.role !== "system");
    if (last?.role === "toolResult") {
      const body = last.content.map(block => block.type === "text" ? block.text : "").join("");
      if (last.isError) {
        limit = body;
        return fauxAssistantMessage(body);
      }
      thread ??= JSON.parse(body).thread_id;
      return fauxAssistantMessage("Waiting for the thread.");
    }
    const call = thread
      ? fauxToolCall("project_thread_send", { thread_id: thread, message: "Review again" })
      : fauxToolCall("project_thread_start", { ...input });
    return fauxAssistantMessage(call, { stopReason: "toolUse" });
  });
  server = await service(pool, users, model);
  const user = server.byUserId.get(account)!;
  const project = await user.create(brief);
  const threads = new Threads(user, project.id);
  await threads.chat(null, "Start reviewing", randomUUID());
  await waitFor("dispatch limit", async () => {
    if (limit && (await user.sessions.retrieve(project.main_id)).status === "idle") return true;
  });
  assert.match(limit, /Consecutive delegation limit reached/);
  assert.equal(runs, 20);
  assert.equal((await user.project(project.id)).consecutive, 20);
  const state = await overview(user, project);
  assert.equal(state.main.messages.at(-1)?.text, limit);
  const sends = state.main.messages.filter(m => m.action === "send");
  assert(sends.length && sends.every(m => m.threadId === thread));
  assert.deepEqual(state.main.messages.slice(-3).map(m => m.action ?? m.text), ["send", "Waiting for the thread.", limit]);
  await threads.archive();
  console.log("PASS report-triggered dispatch stops at the limit and tells the user");
}

try {
  await workflow();
  await directStart();
  await retry();
  await interrupted();
  await limitsAndArchive();
  await autonomousLimit();
} finally {
  await server.close();
  await pool.end?.();
}
