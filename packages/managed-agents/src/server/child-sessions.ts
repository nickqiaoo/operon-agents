/** How a child session's end, or its question, reaches the session that is waiting for it. */
import { createHash } from "node:crypto";
import { emptyUsage } from "operon-agents/advanced";
import type { HarnessSession, PendingRunInterrupt } from "operon-agents";
import type { ManagedEventResource } from "../protocol/types.ts";
import { askId, childRequestId } from "./internal-events.ts";
import type { Drained } from "./session-driver.ts";
import { dispatch, taskTicket, waitId } from "./tasks.ts";
import type { ManagedTask } from "./tasks.ts";
import { blockingEvent, blockingEventId } from "./wire-events.ts";
import type { SessionWork, WorkLease } from "./work.ts";

/** Commit the child's result, then hand it to its parent. */
export async function finishChild(work: SessionWork, task: ManagedTask, lease: WorkLease,
  status: "completed" | "aborted" | "error", output: string, executionUsage?: HarnessSession["lastExecutionUsage"], ifQuiet = false): Promise<void> {
  const store = work.tasks!;
  await store.finish(task, { ...taskTicket(task), status, output, usage: executionUsage?.usage ?? emptyUsage(), executionUsage }, lease.fence, ifQuiet);
  const saved = await store.get(task.taskId);
  if (saved?.result) await dispatch(work, saved);
}

/** End the child of a session that no longer exists: there is no one to tell. */
export async function retireChild(work: SessionWork, task: ManagedTask, lease: WorkLease): Promise<void> {
  const store = work.tasks!;
  await store.finish(task, { ...taskTicket(task), status: "aborted", output: "Archived", usage: emptyUsage() }, lease.fence);
  const saved = await store.get(task.taskId);
  if (saved) await store.sent(saved);
}

/** After a child's lease: report its result, unless it still waits for the user or for a child of its own. */
export async function reportChild(work: SessionWork, task: ManagedTask, lease: WorkLease, session: HarnessSession<any>, result: Drained): Promise<void> {
  const pending = await session.pendingInterruptions();
  if (pending.length && !result.abortReason) {
    const human = pending.filter(item => !waitId(item));
    if (human.length) await askThroughRoot(work, task, human);
    return;
  }
  const snapshot = session.snapshot({ addresses: ["main"], maxMessages: 1 }).agents[0];
  const last = snapshot?.messages.at(-1);
  const text = last?.role === "assistant" ? last.content.flatMap(p => p.type === "text" ? [p.text] : []).join("") : undefined;
  const failure = result.failure ?? (text === undefined ? "Child ended without a response" : undefined);
  await finishChild(work, task, lease, result.abortReason ? "aborted" : failure ? "error" : "completed",
    result.abortReason ?? failure ?? text!, session.lastExecutionUsage ?? snapshot?.executionUsage, !result.abortReason);
}

/** A child never owns the public stream. Route its real human prompts to the root lease. */
async function askThroughRoot(work: SessionWork, task: ManagedTask, pending: readonly PendingRunInterrupt[]): Promise<void> {
  const requests: ManagedEventResource[] = pending.map(item => blockingEvent(item, childRequestId(task.taskId, blockingEventId(item))));
  const eventId = createHash("sha256").update(JSON.stringify(requests.map(r => r.id))).digest("hex");
  await work.append(task.rootId, [{ acceptedAt: Date.now(), event: {
    type: "external.message", id: askId(eventId), event_id: task.taskId, source: "subagent",
    text: JSON.stringify(requests), processed_at: null,
  } }], "existing");
}
