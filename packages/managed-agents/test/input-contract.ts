import assert from "node:assert/strict";
import { ManagedConflictError } from "../src/server/errors.ts";
import type { ManagedSessionStore } from "../src/server/metadata.ts";
import { SessionService } from "../src/server/session-service.ts";
import type { SessionWork } from "../src/server/work.ts";

/** Run against independent API instances backed by the same storage. */
export async function checkInputContract(work: SessionWork, metadataStore: ManagedSessionStore, peer: SessionWork) {
  const api = (work: SessionWork) => new SessionService({ work, metadataStore }).for("contract");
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
  const retried = await a.sendEvents(id, batch, "key");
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
  console.log("PASS input acknowledgement, durable batch idempotency, disposition and result delivery");
}
