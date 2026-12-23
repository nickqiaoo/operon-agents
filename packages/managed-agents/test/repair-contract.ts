import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { emptyUsage } from "operon-agents/advanced";
import { taskTicket, type ManagedTask } from "../src/server/tasks.ts";
import type { SessionWork } from "../src/server/work.ts";

/** Two workers looking at the same durable queues, including late failure reports. */
export async function checkRepairContract(work: SessionWork, peer: SessionWork) {
  const tasks = work.tasks!, other = peer.tasks!;
  const parentId = "repair_root", childId = "repair_child";
  const now = Date.now(), until = now + 60_000;
  const task: ManagedTask = {
    taskId: "repair_task", agentId: "reviewer", parentId, childId, rootId: parentId, ownerKey: "repair",
    runId: "run", toolCallId: "call", type: "review", route: [{ parent: "main", type: "review" }],
    prompt: "check", createdAt: now, deadline: now + 30_000, background: true, sent: false,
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
    await other.finish(task, { ...taskTicket(task), status: "completed", output: "done", usage: emptyUsage() }, child.fence);
  } finally { await child.release(); }
  await tasks.deferDelivery(task, until);
  await tasks.deferExpiry(childId, task.deadline, until);
  const result = (await other.outbox()).find(t => t.taskId === task.taskId);
  assert.equal(result?.result?.output, "done");
  await tasks.deferDelivery(result!, until);
  assert(!await visible());
  await other.sent(result!);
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
