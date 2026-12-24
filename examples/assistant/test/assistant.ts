import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { schema } from "../server/bots.ts";
import type { Bots } from "../server/bots.ts";
import { database } from "../server/database.ts";
import { demo, demoModel } from "../server/demo.ts";
import { service } from "../server/service.ts";

const pool = await database(schema, process.env.ASSISTANT_TEST_PG_URL);
const question = "Which departure would you prefer?";
const model = demoModel((...args) => {
  const messages = args[0].messages;
  const context = JSON.stringify(messages);
  if (context.includes("Choose a departure")) {
    const reply = messages.findLast(m => m.role === "toolResult" && m.toolName === "AskUserQuestion");
    if (!reply) return fauxAssistantMessage(fauxToolCall("AskUserQuestion", { questions: [{
      question, header: "Flight", multi_select: true,
      options: [{ label: "Morning", description: "Arrive before lunch" }, { label: "Afternoon" }],
    }] }), { stopReason: "toolUse" });
    return fauxAssistantMessage("Preferences recorded.");
  }
  if (context.includes("Trigger failure")) throw new Error("Demo run failed");
  if (JSON.stringify(messages.at(-1)).includes("Your context is being compacted")) {
    return fauxAssistantMessage("Previous lookup details omitted.");
  }
  return demo(...args);
});
const server = await service(pool, new Map([["alice-key", "alice"], ["bob-key", "bob"]]), model);
const { app, bots } = server;
type Snapshot = Awaited<ReturnType<Bots["snapshot"]>>;

async function api(path: string, data?: object, expected = 200, token = "alice-key") {
  const response = await app.request("/api/bots" + path, {
    method: data ? "POST" : "GET", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: data ? JSON.stringify(data) : undefined,
  });
  const value = await response.json();
  assert.equal(response.status, expected, JSON.stringify(value));
  return value;
}
const send = (id: string, text: string, mode: "steer" | "follow_up" = "steer") =>
  api("/" + id + "/message", { text, mode, key: randomUUID() });
async function until(id: string, check: (s: Snapshot) => boolean) {
  let state: Snapshot;
  for (let i = 0; i < 240; i++) {
    state = await api("/" + id);
    assert.deepEqual(state.errors, []);
    if (check(state)) return state;
    await delay(90);
  }
  assert.fail(String(check) + "\n" + JSON.stringify(state!));
}
const says = (state: Snapshot, word: string) => state.chat.some(m => m.by !== "You" && m.text.includes(word));

try {
  await api("", undefined, 401, "");
  await api("", { name: "A", userId: "bob" }, 400);
  const { id } = await api("", { name: "Alex", role: "Help with travel and correspondence." });
  const second = (await api("", { name: "Work" })).id;
  const session = bots.service.asUser("alice");
  async function history(sessionId: string) {
    const { data, next_page } = await session.listEvents(sessionId, { limit: 1000 });
    assert.equal(next_page, null);
    return data;
  }
  await api("/" + id, undefined, 404, "bob-key");
  await api("/" + id + "/message", { key: randomUUID(), text: "hi" }, 404, "bob-key");
  await assert.rejects(bots.service.asUser("bob").listTasks(id));
  await send(id, "Friday flights to Shanghai and a leave email");
  const waiting = await until(id, s => s.approvals.length === 1 && says(s, "drafting"));
  assert.equal(waiting.tasks.length, 2);
  const req = waiting.approvals[0]!;
  assert.equal(req.name, "send_mail");
  assert.equal(req.taskId, waiting.tasks.find(t => t.agentId === "mail")!.taskId);
  assert.equal(req.title, "Send demo email to manager@example.test");
  assert.match(req.detail, /May I take Friday off/);
  assert.equal(req.questions, undefined);
  await api("/" + second + "/respond", { target: req.id, answer: "allow", key: randomUUID() }, 409);
  const correction = await send(id, "Morning only");
  const chatting = await until(id, s => says(s, "narrow"));
  assert((await history(id)).some(e => e.id === correction.id && e.type === "user.message" && e.mode === "steer"));
  assert.equal(chatting.approvals.length, 1);
  assert.equal(chatting.tasks.find(t => t.agentId === "mail")?.status, "waiting_user");
  await until(id, s => says(s, "08:15") && s.status === "idle");
  const clock = Date.now;
  Date.now = () => clock() + 2 * 60 * 60 * 1000;
  try {
    await api("/" + id + "/respond", { target: req.id, answer: "allow", key: randomUUID() });
    await until(id, s => says(s, "email sent") && s.status === "idle");
  } finally { Date.now = clock; }
  const done = await until(id, s => s.tasks.every(t => t.status === "completed"));
  assert.equal(done.chat.filter(m => m.text.includes("08:15")).length, 1);
  assert.equal(done.chat.filter(m => m.text.includes("email sent")).length, 1);
  assert(!says(done, "16:30"));
  assert(!says(done, "Private coordination"));
  assert((await history(id)).some(e => e.type === "agent.message" && e.content[0]?.text.includes("Private coordination")));
  console.log("PASS two background agents, live amendment, conversation and approval after two hours, completion, private speech and user isolation");

  let compacted = false;
  const unsubscribe = server.harness.sessions.onOpened(session => {
    if (session.id !== id) return;
    session.compaction.request();
    return session.onEvent(event => {
      if (event.type === "compaction.completed" && event.compactedCount > 0) compacted = true;
    });
  });
  await send(id, "Tasks");
  const afterCompact = await until(id, s => says(s, "background_tasks: 2") && s.status === "idle");
  unsubscribe();
  assert(compacted);
  const report = afterCompact.chat.find(m => m.text.includes("background_tasks: 2"))!.text;
  assert.match(report, /08:15/);
  assert.match(report, /Leave request/);
  console.log("PASS actual context compaction followed by BackgroundList with both task summaries");

  await Promise.all([bots.say("alice", id, "duplicate", "Test reply"), bots.say("alice", id, "duplicate", "Test reply")]);
  const saved = await until(id, s => says(s, "Test reply"));
  assert.equal(saved.chat.filter(m => m.id === "duplicate").length, 1);
  assert.deepEqual((await api("/" + second)).chat, []);
  console.log("PASS speech deduplication and assistant isolation");

  await send(second, "flights");
  const active = await until(second, s => s.approvals.length === 1 && s.tasks.length === 2 && s.status === "idle" && says(s, "drafting"));
  const task = active.tasks.find(t => t.agentId === "mail")!;
  await api("/" + second + "/stop", {});
  const paused = await until(second, s => s.stopped && s.status === "idle");
  assert.equal(paused.approvals.length, 1);
  await api("/" + second + "/tasks/" + task.taskId + "/stop", {}, 404, "bob-key");
  assert((await api("/" + second + "/tasks/" + task.taskId + "/stop", {})).ok);
  const afterStop = await until(second, s => s.tasks.some(t => t.status === "aborted") && s.approvals.length === 0);
  assert(afterStop.stopped);
  assert.deepEqual(afterStop.chat, paused.chat);
  assert(afterStop.tasks.some(t => t.agentId === "flights" && t.status === "running"));
  console.log("PASS stop one task without waking the main conversation");

  const busy = (await api("", { name: "Busy" })).id;
  await send(busy, "flights");
  const approval = await until(busy, s => s.approvals.length === 1 && s.tasks.some(t => t.status === "waiting_user"));
  for (let i = 0; i < 3; i++) {
    await session.sendEvents(busy, {
      events: Array.from({ length: 50 }, (_, j) => ({
        type: "user.message", mode: "follow_up", content: [{ type: "text", text: "Update " + (50 * i + j) }],
      })),
    });
  }
  const recent = await until(busy, s => s.status === "idle" && s.chat.some(m =>
    m.text === "Update 149" && "disposition" in m && m.disposition === "consumed"));
  assert.deepEqual(recent.approvals, approval.approvals);
  assert(!recent.chat.some(m => m.text === "Update 0"));
  assert(recent.chat.length <= 100);
  console.log("PASS pending child approvals survive a long conversation");

  const finished = await until(second, s => s.tasks.some(t => t.agentId === "flights" && t.status === "completed"));
  assert(finished.stopped);
  assert.deepEqual(finished.chat, paused.chat);
  const followUp = await send(second, "Tasks", "follow_up");
  // send_to_user can commit before the worker marks the follow-up as consumed.
  const resumed = await until(second, s => s.status === "idle" && says(s, "08:15") &&
    s.chat.some(m => m.id === followUp.id && "disposition" in m && m.disposition === "consumed"));
  assert((await history(second)).some(e => e.id === followUp.id && e.type === "user.message" && e.mode === "follow_up"));
  assert(!resumed.stopped);
  console.log("PASS completion stays quiet after stop until a new user message");

  const settled = await until(busy, s => s.status === "idle" && says(s, "08:15"));
  assert.deepEqual(settled.approvals, approval.approvals);

  const picker = (await api("", { name: "Travel" })).id;
  await send(picker, "Choose a departure");
  const [prompt] = (await until(picker, s => s.approvals.length === 1)).approvals;
  assert(prompt);
  assert.equal(prompt.taskId, undefined);
  assert.deepEqual(prompt.questions, [{
    question, header: "Flight", multiSelect: true,
    options: [{ label: "Morning", description: "Arrive before lunch" }, { label: "Afternoon", description: "" }],
  }]);
  const answer = "Morning, or any flight before noon";
  await api("/" + picker + "/respond", { target: prompt.id, answer, key: randomUUID() });
  await until(picker, s => !s.approvals.length && s.status === "idle");
  const result = (await history(picker)).find(e => e.type === "agent.tool_result" && e.tool_use_id === prompt.id);
  assert(result?.type === "agent.tool_result" && Array.isArray(result.content));
  assert.deepEqual(JSON.parse(result.content[0]!.text), { answers: { [question]: answer } });
  console.log("PASS question options and text answer reach the model");

  const failed = (await api("", { name: "Failure" })).id;
  await send(failed, "Trigger failure");
  let snapshot: Snapshot = await api("/" + failed);
  for (let i = 0; i < 120 && !snapshot.errors.length; i++) {
    await delay(90);
    snapshot = await api("/" + failed);
  }
  assert.match(snapshot.errors.at(-1)!, /Demo run failed/);
  console.log("PASS execution failure is visible in chat");
} finally { await server.close(); }
