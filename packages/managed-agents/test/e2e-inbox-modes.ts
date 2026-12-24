import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createServerHarness } from "operon-agents";
import { MemorySessionRepository } from "operon-agents/advanced";
import { MemoryManagedSessionStore, MemorySessionWork, SessionService, SessionWorker } from "../src/server/index.ts";
import { fauxAssistantMessage, registerFauxProvider } from "./faux.ts";

const message = (text: string, mode?: "steer" | "follow_up") =>
  ({ type: "user.message" as const, content: [{ type: "text" as const, text }], ...(mode && { mode }) });
const say = (text: string) => fauxAssistantMessage(text, { stopReason: "stop" });
async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 400; i++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail(String(check));
}
async function fixture() {
  const faux = registerFauxProvider();
  const repo = new MemorySessionRepository();
  const work = new MemorySessionWork();
  const metadataStore = new MemoryManagedSessionStore();
  const service = new SessionService({ work, metadataStore }).asUser("alice");
  const { id } = await service.create({ agent: "default", environment_id: "default" });
  const harness = await createServerHarness({ ...faux.harnessModel(), infrastructure: () => ({ sessionRepository: repo }) });
  const errors: unknown[] = [];
  const worker = new SessionWorker({
    harness, work, metadataStore, environments: { resolve: () => ({ workDir: "/" }) },
    concurrency: 1, inputPollIntervalMs: 10, claimIntervalMs: 10, onError: e => errors.push(e),
  });
  const idle = () => until(async () => !(await work.peek(id)) && (await service.retrieve(id)).status === "idle");
  return { faux, id, worker, work, repo, service, idle, harness,
    async [Symbol.asyncDispose]() {
      await worker.stop();
      faux.unregister();
      assert.deepEqual(errors, []);
    },
  };
}

// Simulate death between the journal append and the acknowledgement.
async function resumeBeforeFollowUp() {
  await using f = await fixture();
  const sent = await f.service.sendEvents(f.id, { events: [message("original work")] });
  const previous = await createServerHarness({ ...f.faux.harnessModel(), infrastructure: () => ({ sessionRepository: f.repo }) });
  const old = await previous.sessions.asUser("alice").create({ id: f.id, workDir: "/" });
  const store = old.core.store!;
  await store.appendRecord({ type: "event.lifecycle", address: "main", event: { type: "turn.started", turnId: "old" } });
  await store.appendRecord({ type: "context.append_message", address: "main",
    message: { role: "user", content: "original work", timestamp: Date.now() },
    origin: { kind: "user", steerId: sent.data[0]!.id } });
  await old.close();
  await previous.close();
  await f.work.append(f.id, [{ acceptedAt: Date.now(), event: {
    ...message("later work", "follow_up"), id: "later", processed_at: null,
  } }]);
  const seen: string[] = [];
  f.faux.setResponses(["original", "later"].map(answer => context => {
    seen.push(JSON.stringify(context.messages));
    return say(answer);
  }));
  await f.worker.start();
  await f.idle();
  assert.match(seen[0]!, /original work/);
  assert.doesNotMatch(seen[0]!, /later work/);
  assert.match(seen[1]!, /later work/);
  assert.equal(seen.length, 2);
  assert(!(await f.service.listEvents(f.id)).data.some(e => e.type === "session.error"));
}

async function oneBatch(size: number) {
  await using f = await fixture();
  const inputs = [];
  for (let i = 0; i < size; i++) {
    inputs.push(await f.service.sendEvents(f.id, { events: [message("queued-" + i, "follow_up")] }));
  }
  let seen = "";
  f.faux.setResponses([ctx => {
    seen = JSON.stringify(ctx.messages);
    return say("combined");
  }]);
  await f.worker.start();
  await f.idle();
  assert.deepEqual(seen.match(/queued-\d+/g), inputs.map((_, i) => "queued-" + i));
  const answers = new Set<string>();
  for (const input of inputs) {
    const result = await f.service.listEvents(f.id, { page: input.result_page });
    assert.equal(result.data[0]?.id, input.data[0]!.id);
    const answer = result.data.find(e => e.type === "agent.message");
    assert(answer);
    answers.add(answer.id);
  }
  assert.equal(answers.size, 1);
  assert.equal((await f.service.listEvents(f.id)).data.filter(e => e.type === "session.status_running").length, 1);
}

async function bypassBacklog() {
  await using f = await fixture();
  let open!: () => void;
  const hold = new Promise<void>(resolve => { open = resolve; });
  const seen: string[] = [];
  f.faux.setResponses(Array.from({ length: 4 }, (_, i) => async ctx => {
    seen.push(JSON.stringify(ctx.messages.filter(m => m.role === "user")));
    if (i === 0) await hold;
    return say("reply " + i);
  }));
  await f.service.sendEvents(f.id, { events: [message("first")] });
  await f.worker.start();
  try {
    await until(async () => seen.length > 0);
    for (let i = 0; i < 70; i++) await f.service.sendEvents(f.id, { events: [message("later-" + i, "follow_up")] });
    await f.service.deliverExternal(f.id, { type: "external.message", text: "later-70", mode: "follow_up", source: "ci", event_id: "1" });
    await f.service.deliverExternal(f.id, { type: "external.message", text: "now-A", mode: "steer", source: "ci", event_id: "2" });
    await f.service.sendEvents(f.id, { events: [message("now-B")] });
    const store = (await f.repo.open(f.id))!.store;
    await until(async () => (await store.readRecordPage({ limit: 40 })).data.some(r => JSON.stringify(r.record).includes("now-B")));
  } finally { open(); }
  await f.idle();
  assert.match(seen[1]!, /now-A.*now-B/);
  assert.doesNotMatch(seen[1]!, /later-/);
  assert.equal(seen[2]!.match(/later-\d+/g)?.length, 64);
  assert.deepEqual(seen[3]!.match(/later-\d+/g), Array.from({ length: 71 }, (_, i) => "later-" + i));
}

async function stoppedBacklog() {
  await using f = await fixture();
  for (let i = 0; i < 70; i++) await f.service.delegate(f.id, {
    text: "work-" + i, operationId: String(i), mode: "follow_up",
  });
  await f.service.sendEvents(f.id, { events: [message("drop me"), { type: "user.interrupt" }] });
  const calls: string[] = [];
  f.faux.setResponses([1, 2].map(i => ctx => {
    calls.push(JSON.stringify(ctx.messages.filter(m => m.role === "user")));
    return say(String(i));
  }));
  await f.worker.start();
  await f.idle();
  assert.equal((await f.work.pending(f.id)).length, 70);
  assert.equal((await f.work.pending(f.id, { limit: 1, kind: "ready" })).length, 0);
  await f.service.delegate(f.id, { text: "work-0", operationId: "0", mode: "follow_up" });
  await f.idle();
  assert.equal(calls.length, 0);
  await f.service.sendEvents(f.id, { events: [message("continue")] });
  await f.idle();
  assert.deepEqual(calls.at(-1)!.match(/work-\d+/g), Array.from({ length: 70 }, (_, i) => "work-" + i));
  assert.doesNotMatch(calls.at(-1)!, /drop me/);
  assert.equal(calls.length, 2);
}

await resumeBeforeFollowUp();
await oneBatch(2);
await oneBatch(8);
await bypassBacklog();
await stoppedBacklog();
console.log("PASS inbox modes, result pages, recovery, backlog and stop");
