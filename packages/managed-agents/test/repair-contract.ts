import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { emptyUsage } from "operon-agents/advanced";
import { doneId } from "../src/server/internal-events.ts";
import { taskClock, taskTicket } from "../src/server/tasks.ts";
import type { ManagedTask } from "../src/server/tasks.ts";
import type { SessionWork } from "../src/server/work.ts";

/** Two workers looking at the same durable queues, including late failure reports. */
export async function checkRepairContract(work: SessionWork, peer: SessionWork) {
  const tasks = work.tasks!, other = peer.tasks!;
  const parentId = "repair_root", childId = "repair_child";
  const now = Date.now(), until = now + 60_000;
  const task: ManagedTask = {
    taskId: "repair_task", agentId: "reviewer", parentId, childId, rootId: parentId, ownerKey: "repair",
    runId: "run", toolCallId: "call", type: "review", route: [{ parent: "main", type: "review" }],
    prompt: "check", title: "Review", createdAt: now, deadline: now + 30_000, background: true, sent: false,
  };
  const root = (await work.acquire(parentId))!;
  const at = now - 100;
  try {
    await tasks.insert(task, root.fence, {});
    await work.refreshes!.schedule(parentId, at, root.fence);
  } finally { await root.release(); }
  const visible = async () => (await other.outbox()).some(t => t.taskId === task.taskId);
  const refresh = async () => (await peer.refreshes!.due()).find(row => row.sessionId === parentId)?.at;
  assert(await visible());
  assert(await other.hasPendingResult(parentId));
  assert.equal(await refresh(), at);
  const retryAt = Date.now() + 300;
  await tasks.deferDelivery(task, retryAt);
  await work.refreshes!.defer(parentId, at, retryAt);
  assert(!await visible());
  assert.equal(await refresh(), undefined);
  await delay(Math.max(0, retryAt - Date.now()) + 50);
  assert(await visible());
  assert.equal(await refresh(), at, "retry must reuse the original refresh event id");
  await tasks.deferDelivery(task, until);
  assert((await other.expired(task.deadline)).includes(childId), "a delayed spawn must still expire on time");
  await tasks.deferExpiry(childId, task.deadline, until);
  assert(!(await other.expired(task.deadline)).includes(childId));
  assert((await other.expired(until)).includes(childId));

  // A child can finish before the dispatching worker gets a failed write receipt.
  const child = (await peer.acquire(childId))!;
  try {
    const paused = taskClock(task, true, now + 10_000);
    await other.updateClock(paused, child.fence);
    const [row] = await tasks.page(parentId, 1, undefined, "active");
    assert.equal(row?.title, "Review");
    assert.equal(row?.status, "waiting_user");
    const later = now + 3_600_000;
    assert(!(await tasks.expired(later)).includes(childId), "the active budget is paused across workers");
    assert((await tasks.expired(now + 8 * 86_400_000)).includes(childId), "the user wait is bounded");
    const active = taskClock((await tasks.get(task.taskId))!, false, later);
    assert.equal(active.deadline, later + 20_000);
    await other.updateClock(active, child.fence);
    const completion = { ...taskTicket(task), status: "completed" as const, output: "done", usage: emptyUsage() };
    await work.wake(childId);
    await other.finish(task, completion, child.fence, true);
    assert.equal((await tasks.get(task.taskId))?.result, undefined, "a wake raced the last pull");
    await child.clearWake();
    await other.finish(task, completion, child.fence, true);
    assert.equal((await tasks.page(parentId, 1))[0]?.summary, "done");
  } finally { await child.release(); }
  await tasks.deferDelivery(task, until);
  await tasks.deferExpiry(childId, task.deadline, until);
  const result = (await other.outbox()).find(t => t.taskId === task.taskId);
  assert.equal(result?.result?.output, "done");
  await tasks.deferDelivery(result!, until);
  assert(!await visible());
  assert(await tasks.hasPendingResult(parentId), "completion still in the outbox");
  const eventId = doneId(task.taskId);
  await peer.append(parentId, [{ acceptedAt: Date.now(), event: {
    id: eventId, type: "external.message", source: "subagent", event_id: task.taskId,
    text: JSON.stringify(result!.result), processed_at: null,
  } }], "existing");
  assert(await tasks.hasPendingResult(parentId), "unsettled result still needs processing");
  const consumer = (await work.acquire(parentId))!;
  try {
    await work.settleInputs(parentId, [eventId], "consumed", consumer.fence);
    // The sender could die immediately after clearing its outbox. It cannot
    // be responsible for waking this consumer a second time.
    assert(!await tasks.hasPendingResult(parentId), "a consumed result must not block the parent report before sent");
  } finally { await consumer.release(); }
  await other.sent(result!);
  assert(!await tasks.hasPendingResult(parentId));
  assert((await tasks.get(task.taskId))?.sent);

  const rescheduled = (await peer.acquire(parentId))!;
  try { await peer.refreshes!.schedule(parentId, at + 1, rescheduled.fence); }
  finally { await rescheduled.release(); }
  await work.refreshes!.defer(parentId, at, until);
  assert.equal(await refresh(), at + 1, "a late refresh failure must not delay a new schedule");
  await tasks.purge(parentId);
  await work.purge(childId);
  await work.purge(parentId);
  console.log("PASS shared repair backoff, expiry, result delivery and refresh identity");
}
