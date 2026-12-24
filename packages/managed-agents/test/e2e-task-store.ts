import assert from "node:assert/strict";
import { emptyUsage } from "operon-agents/advanced";
import { MemoryManagedSessionStore, MemorySessionWork, PgSessionWork, SessionService, WorkLeaseLostError } from "../src/server/index.ts";
import { createTaskExecutor, dispatch, taskTicket } from "../src/server/tasks.ts";
import { checkRepairContract } from "./repair-contract.ts";

const work = new MemorySessionWork();
await checkRepairContract(work, work);
const root = (await work.acquire("a"))!;
const other = (await work.acquire("b"))!;
const primary = createTaskExecutor(work, root, "alice", undefined, { perUser: 1 });
const sibling = createTaskExecutor(work, other, "alice", undefined, { perUser: 1 });
assert(primary && sibling);
const request = { runId: "r", parent: "main", type: "review", toolCallId: "one", invocationId: "t1/1/one", prompt: "check", background: false };
const ticket = await primary.submit(request);
assert.deepEqual(await primary.submit(request), ticket);
await assert.rejects(sibling.submit(request), /quota/);
const [prepared] = await work.tasks.prepared(root.sessionId);
assert(prepared);
const api = new SessionService({ work, metadataStore: new MemoryManagedSessionStore() });
await assert.rejects(api.taskRoot(prepared.childId), /user scope/);
assert.equal(await api.asUser("alice").taskRoot(prepared.childId), root.sessionId);
assert.equal(await api.asUser("bob").taskRoot(prepared.childId), undefined);
assert.equal(await work.claim(), undefined);
assert.deepEqual(await work.tasks.outbox(), []);
await dispatch(work, prepared);
await dispatch(work, prepared);
assert.equal((await work.pending(prepared.childId)).length, 1);
const initial = (await work.claim())!;
assert.equal(initial.sessionId, prepared.childId);
const nested = createTaskExecutor(work, initial, "alice", prepared, { maxDepth: 1 });
assert(nested);
await assert.rejects(nested.submit(request), /depth/);
await initial.release();
const active = (await work.acquire(prepared.childId))!;
const result = { ...taskTicket(prepared), status: "completed" as const, usage: emptyUsage(), output: "ok" };
await assert.rejects(work.tasks.finish(prepared, result, initial.fence), WorkLeaseLostError);
await work.tasks.finish(prepared, result, active.fence);
await active.release();
assert.equal(await api.asUser("alice").taskRoot(prepared.childId), undefined);

// Crash after the terminal transition, then retry the outbox twice.
const [done] = await work.tasks.outbox();
assert(done);
await dispatch(work, done);
await dispatch(work, done);
assert.equal((await work.pending("a")).length, 1);
assert.deepEqual(await work.tasks.outbox(), []);
const next = await sibling.submit({ ...request, background: true });
assert.notEqual(next.taskId, ticket.taskId);
assert.equal(await primary.cancel?.(next.taskId), false);
assert.equal(await sibling.cancel?.(next.taskId), true);
assert(await work.tasks.cancelled(next.taskId));
await root.release();
await other.release();
console.log("PASS task quotas, depth, fenced completion, scoped cancellation and duplicate deliveries");

// An old SELECT * row may have no user_id. String(undefined) is a valid user ID.
const pool = { query: async () => ({ rows: [{ child_id: "child", root_id: "root" }] }) };
const sql = new SessionService({
  work: new PgSessionWork({ pool, ownerId: "worker" }), metadataStore: new MemoryManagedSessionStore(),
});
assert.equal(await sql.asUser("undefined").taskRoot("child"), undefined);

