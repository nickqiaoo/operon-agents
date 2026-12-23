/** What the managed layer sends itself must mean the same thing to every work table and the driver. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ManagedInputResource } from "../src/protocol/types.ts";
import {
  answerId, askId, childRequestId, CONTROL_EVENT_SQL, doneId, isControlEvent, isDisposable, isExternalDelivery, parseChildRequest, refreshId, spawnId,
} from "../src/server/internal-events.ts";
import { MemorySessionWork } from "../src/server/work-memory.ts";

const task = "task_" + "a".repeat(32);
const at = { processed_at: null } as const;
const events = {
  message: { ...at, id: "sevt_1", type: "user.message", content: [] },
  external: { ...at, id: "sevt_ext_1", type: "external.message", source: "x", event_id: "1", text: "hi" },
  interrupt: { ...at, id: "sevt_2", type: "user.interrupt" },
  question: { ...at, id: askId("d"), type: "external.message", source: "subagent", event_id: task, text: "[]" },
  completion: { ...at, id: doneId(task), type: "external.wake", source: "subagent", event_id: task },
  backgroundCompletion: { ...at, id: doneId(task), type: "external.message", source: "subagent", event_id: task, text: "{}" },
  refresh: { ...at, id: refreshId(5), type: "external.wake", source: "remote_tasks", event_id: "5" },
  spawn: { ...at, id: spawnId(task), type: "user.message", content: [] },
  answer: { ...at, id: answerId("sevt_3"), type: "user.custom_tool_result", custom_tool_use_id: "sevt_4", content: [] },
} satisfies Record<string, ManagedInputResource>;
const entry = (event: ManagedInputResource) => [{ event, acceptedAt: 0 }];
const matching = (predicate: (event: ManagedInputResource) => boolean) =>
  Object.entries(events).filter(([, event]) => predicate(event)).map(([name]) => name);

test("each predicate names exactly its own events", () => {
  assert.deepEqual(matching(isControlEvent), ["interrupt", "question", "completion", "answer"]);
  assert.deepEqual(matching(event => isDisposable(entry(event))), ["question", "completion", "backgroundCompletion", "refresh"]);
  assert.deepEqual(matching(event => isExternalDelivery(entry(event))),
    ["external", "question", "completion", "backgroundCompletion", "refresh", "spawn", "answer"]);
  assert.deepEqual(parseChildRequest(childRequestId(task, "sevt_9")), { taskId: task, eventId: "sevt_9" });
  assert.equal(parseChildRequest("sevt_9"), undefined);
});

test("the SQL filter agrees with the predicate", () => {
  // The fragment is a disjunction of simple comparisons: evaluate it as one.
  const evaluate = (event: ManagedInputResource) => new Function("event_type", "event_id", "LEFT", "has", "return " + CONTROL_EVENT_SQL
    .replace(/event_type IN \(([^)]*)\)/, "has([$1], event_type)")
    .replaceAll(" = ", " === ").replaceAll(" AND ", " && ").replace(/\bOR\b/g, "||"))(
    event.type, event.id, (text: string, n: number) => text.slice(0, n), (list: string[], value: string) => list.includes(value)) as boolean;
  assert.deepEqual(matching(evaluate), matching(isControlEvent));
});

test("a background child finishing leaves a session waiting on a person as it was", async () => {
  for (const [event, status] of [[events.backgroundCompletion, "idle"], [events.completion, "running"]] as const) {
    const work = new MemorySessionWork();
    await work.append("s", entry(events.message));
    const lease = (await work.acquire("s"))!;
    await work.settleInputs("s", [events.message.id], "consumed", lease.fence);
    await lease.clearWake();
    await lease.release("waiting_input");
    await work.append("s", entry(event), "existing");
    assert.equal((await work.statuses(["s"])).get("s"), status);
    // Either way a worker is told to look.
    assert.equal((await work.claim())?.sessionId, "s");
  }
});
