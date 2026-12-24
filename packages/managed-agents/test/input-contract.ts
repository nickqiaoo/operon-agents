import { createHash } from "node:crypto";
import { SessionReporter, deliverReport } from "../src/server/reports.ts";
import assert from "node:assert/strict";
import { ManagedConflictError } from "../src/server/errors.ts";
import type { ManagedSessionStore } from "../src/server/metadata.ts";
import { SessionService } from "../src/server/session-service.ts";
import type { SessionWork } from "../src/server/work.ts";

/** Run against independent API instances backed by the same storage. */
export async function checkInputContract(work: SessionWork, metadataStore: ManagedSessionStore, peer: SessionWork) {
  const api = (work: SessionWork) => new SessionService({ work, metadataStore }).asUser("contract");
  const a = api(work), b = api(peer);
  const create = () => a.create({ agent: "test", environment_id: "test" });
  const { id } = await create();
  const message = (text: string) => ({ type: "user.message" as const, content: [{ type: "text" as const, text }] });
  const batch = { events: [message("first"), message("second")] };
  const append = work.append;
  try {
    work.append = async (...args) => {
      await append.apply(work, args);
      throw new Error("lost commit receipt");
    };
    await assert.rejects(a.sendEvents(id, batch, "key"), /lost commit receipt/);
  } finally { work.append = append; }
  // A pre-mode receipt uses the exact JSON of the old schema.
  const oldDigest = createHash("sha256").update(JSON.stringify(batch.events)).digest("hex");
  const retried = await a.sendEvents(id, batch, "key");
  await peer.append(id, retried.data.map((event, i) => ({ acceptedAt: Date.now(), event,
    ...(i === 0 && { delivery: { digest: oldDigest, count: 2 } }),
  })));
  assert(retried.data.every(e => e.disposition === "pending" && e.processed_at === null));
  assert.deepEqual(await b.sendEvents(id, { events: batch.events.map(({ type, content }) => ({
    content: content.map(({ text, type }) => ({ text, type })), type,
  })) }, "key"), retried);
  assert.deepEqual(await b.sendEvents(id, batch, "key"), retried);
  assert.deepEqual((await work.pending(id)).map(e => e.event.id), retried.data.map(e => e.id));
  await assert.rejects(b.sendEvents(id, { events: [message("first")] }, "key"), ManagedConflictError);
  await assert.rejects(a.sendEvents(id, { events: [message("first"), message("other")] }, "key"), ManagedConflictError);
  await assert.rejects(b.sendEvents(id, { events: [...batch.events, message("extra")] }, "key"), ManagedConflictError);
  const single = { events: [message("once")] };
  const [one, two] = await Promise.all([a.sendEvents(id, single, "same"), b.sendEvents(id, single, "same")]);
  assert.deepEqual(one, two);
  assert(one.result_page);
  assert.equal((await peer.pending(id)).length, 3);
  const lease = (await work.acquire(id))!;
  try {
    await work.settleInputs(id, retried.data.map(e => e.id), "discarded", lease.fence);
    await work.settleInputs(id, [one.data[0]!.id], "consumed", lease.fence);
    await work.recordOutput(id, [
      { type: "agent.message", content: [{ type: "text", text: "answer" }], id: "answer", processed_at: null },
      { type: "session.status_idle", stop_reason: { type: "end_turn" }, id: "idle", processed_at: null },
    ], lease.fence);
    assert.equal((await b.listEvents(id)).data.at(-1)?.id, "idle");
    assert.deepEqual((await b.listEvents(id, { page: one.result_page })).data.map(e => e.id), [one.data[0]!.id]);
    await lease.release("idle");
  } finally { await lease.release(); }
  const page = await b.listEvents(id, { page: one.result_page, limit: 1 });
  assert(page.next_page);
  const next = (await peer.acquire(id))!;
  try {
    const nextIdle = { type: "session.status_idle" as const, id: "next-idle",
      stop_reason: { type: "end_turn" as const, outcome: "failed" as const,
        error: { type: "worker_lost", message: "lost worker" } }, processed_at: null };
    await peer.recordOutput(id, [nextIdle], next.fence);
    assert.deepEqual((await b.listEvents(id, { page: page.next_page })).data.map(e => e.id), ["answer", "idle"]);
    await next.settleOutput();
    await next.settleOutput(); // the first receipt may have been lost
    const replay = (await b.listEvents(id, { page: page.next_page })).data;
    assert.deepEqual(replay.map(e => e.id), ["answer", "idle", "next-idle"]);
    const last = replay.at(-1);
    assert(last?.type === "session.status_idle");
    assert.deepEqual(last.stop_reason, nextIdle.stop_reason);
  } finally { await next.release("idle"); }
  assert.deepEqual(await b.sendEvents(id, single, "same"), one);
  assert.deepEqual(await a.sendEvents(id, batch, "key"), retried);
  assert.equal((await a.retrieve(id)).status, "idle");
  assert.equal((await peer.pending(id)).length, 0);
  const history = (await a.listEvents(id)).data;
  assert.equal(history.length, 6);
  assert(!history.some(event => "delivery" in event || "request_digest" in event || "request_size" in event));
  assert.deepEqual(history.filter(e => e.type === "user.message").map(e => e.disposition),
    ["discarded", "discarded", "consumed"]);

  const other = await create();
  const dropped = await b.sendEvents(other.id, single, "same");
  assert.notEqual(dropped.data[0]!.id, one.data[0]!.id);
  const held = (await work.acquire(other.id))!;
  try {
    await work.settleInputs(other.id, [dropped.data[0]!.id], "discarded", held.fence);
    await work.settleInputs(other.id, [dropped.data[0]!.id], "consumed", held.fence);
    await work.recordOutput(other.id, [{ type: "session.status_idle", id: "later",
      stop_reason: { type: "end_turn" }, processed_at: null }], held.fence);
    await held.settleOutput();
    const result = await a.listEvents(other.id, { page: dropped.result_page });
    assert.equal(result.data.length, 1);
    assert.equal(result.data[0]?.type === "user.message" && result.data[0].disposition, "discarded");
    assert.equal(result.next_page, null);
  } finally { await held.release("idle"); }
  const scoped = { agent: "test", environment_id: "test" };
  const main = await create();
  const [t, retry] = await Promise.all([a, b].map(api => api.create(scoped, { reportTo: main.id, operationId: main.id })));
  assert(t && retry);
  assert.equal(t.id, retry.id);
  assert.equal((await peer.reportState(t.id))?.to, main.id);
  const foreign = new SessionService({ work, metadataStore }).asUser("foreign");
  await assert.rejects(foreign.create(scoped, { reportTo: main.id }));
  await assert.rejects(foreign.delegate(t.id, { text: "forged", operationId: "1" }));
  await assert.rejects(foreign.latestReport(t.id));
  await assert.rejects(foreign.withIdleSession(t.id, async () => "forbidden"));
  await b.withIdleSession(t.id, async () => {
    await assert.rejects(a.withIdleSession(t.id, async () => assert.fail("busy")), /Session is busy/);
    assert.equal(await work.acquire(t.id), undefined, "binding change excludes a concurrent open");
  });
  await assert.rejects(a.create(scoped, { operationId: main.id }), /different destination/);
  await assert.rejects(a.create({ ...scoped, reportTo: main.id } as typeof scoped));
  await assert.rejects(a.sendEvents(t.id, { events: [{ ...message("forged"), delegation: { from: main.id } } as ReturnType<typeof message>] }));
  const task = { operationId: "one", text: "a task", mode: "follow_up" as const };
  const sent = await a.delegate(t.id, task);
  await assert.rejects(b.withIdleSession(t.id, async () => assert.fail("queued")), /Session is busy/);
  assert.deepEqual(await b.delegate(t.id, task), sent);
  const urgent = await b.sendEvents(t.id, { events: [{ ...message("urgent"), mode: "steer" }] });
  const steering = await work.pending(t.id, { kind: "steer", limit: 1 });
  assert.equal(steering[0]?.event.id, urgent.data[0]!.id);
  const stop = await a.sendEvents(t.id, { events: [{ type: "user.interrupt" }] });
  const holder = (await peer.acquire(t.id))!;
  assert(holder.stopped);
  await peer.settleInputs(t.id, [urgent.data[0]!.id], "discarded", holder.fence);
  await peer.settleInputs(t.id, [stop.data[0]!.id], "consumed", holder.fence);
  assert.equal((await work.pending(t.id, { kind: "ready", limit: 1 })).length, 0);
  await new SessionReporter(peer, holder).settle([], true);
  await holder.release("idle");
  assert.equal((await a.retrieve(main.id)).status, "idle");
  assert.equal((await b.latestReport(t.id))?.status, "stopped");
  assert.deepEqual((await a.latestReport(t.id))?.pending, [sent.messageId]);
  await b.delegate(t.id, task);
  assert.equal((await a.retrieve(t.id)).status, "idle");
  assert.equal((await peer.pending(t.id, { kind: "ready", limit: 1 })).length, 0);
  const bypassing = await b.sendEvents(main.id, { events: [{ ...message("steer"), mode: "steer" }] });
  const busy = (await peer.acquire(main.id))!;
  await peer.settleInputs(main.id, [bypassing.data[0]!.id], "consumed", busy.fence);
  await busy.release("idle");
  assert.equal((await work.pending(main.id, { kind: "ready", limit: 10 })).length, 1,
    "consuming a later steer must not hide the eligible follow-up");
  const resume = await b.sendEvents(t.id, { events: [message("continue")] });
  const live = (await work.acquire(t.id))!;
  const ready = await peer.pending(t.id, { kind: "ready", limit: 10 });
  assert.deepEqual(ready.map(x => x.event.id), [sent.messageId, resume.data[0]!.id]);
  await work.settleInputs(t.id, ready.map(x => x.event.id), "consumed", live.fence);
  await work.recordOutput(t.id, [
    { type: "agent.message", id: "a", processed_at: null, content: [{ type: "text", text: "done" }] },
    { type: "session.status_idle", id: "end", processed_at: null, stop_reason: { type: "end_turn", outcome: "completed" } },
  ], live.fence);
  const original = work.finishReport;
  try {
    work.finishReport = async () => { throw new Error("lost report receipt"); };
    await assert.rejects(new SessionReporter(work, live).settle(), /lost report receipt/);
  } finally { work.finishReport = original; await live.release("idle"); }
  const unsent = (await peer.pendingReports()).find(state => state.latest?.from === t.id)!;
  assert.deepEqual(unsent.latest?.handled, [sent.messageId]);
  assert.deepEqual(unsent.latest?.userMessages, ["continue"]);
  await Promise.all([deliverReport(work, unsent), deliverReport(peer, unsent)]);
  assert.equal((await work.pendingReports()).some(x => x.to === main.id), false);
  assert.equal((await work.pending(main.id, { kind: "ready", limit: 10 })).length, 2);
  const target = (await create()).id;
  const sendPeer = (i: number) => (i % 2 ? a : b).deliverExternal(target, { type: "external.message",
    actor: "team/alice", source: "peer", event_id: String(i), mode: "follow_up", text: "hello" }, { capacity: 2 });
  const [firstPeer, secondPeer] = await Promise.all([sendPeer(0), sendPeer(1)]);
  assert.notEqual(firstPeer, secondPeer);
  await assert.rejects(sendPeer(2), /mailbox_full/);
  assert.equal(await sendPeer(0), firstPeer);
  assert.equal((await work.pending(target)).length, 2);
  const taking = (await work.acquire(target))!;
  await work.settleInputs(target, [firstPeer], "consumed", taking.fence);
  await taking.release("idle");
  const nextPeer = await sendPeer(5);
  assert.equal(await sendPeer(0), firstPeer);
  assert.deepEqual((await peer.pending(target)).map(e => e.event.id), [secondPeer, nextPeer]);
  await a.archive(main.id, { discardPending: true });
  assert.equal((await peer.pending(main.id)).length, 0);
  console.log("PASS cross-worker delivery modes, stop, reports, tenant isolation and peer capacity");
  console.log("PASS input acknowledgement, durable batch idempotency, disposition and result delivery");
}
