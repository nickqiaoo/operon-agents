/** Following a session's log without owning its writer. */
import { strict as assert } from "node:assert";
import { MemoryStore, watchRecordsByPolling, type AgentRecord } from "../index.ts";

async function watchDeliversAppendsAndCatchesUp(): Promise<void> {
  const store = new MemoryStore();
  const say = (text: string): AgentRecord => ({
    type: "custom",
    name: "probe",
    data: text,
  });
  // Two records exist BEFORE anyone watches: a late watcher must catch up, not miss them.
  await store.appendRecord(say("one"));
  await store.appendRecord(say("two"));

  const controller = new AbortController();
  const seen: string[] = [];
  const done = (async () => {
    for await (const stored of watchRecordsByPolling(store, { signal: controller.signal, pollMs: 5 })) {
      // The store prepends a `metadata` record to an empty shard; a watcher sees the raw log.
      if (stored.record.type !== "custom") continue;
      seen.push((stored.record as { data: string }).data);
      if (seen.length === 4) controller.abort();
    }
  })();

  // And two that land while the watch is already running.
  await new Promise((r) => setTimeout(r, 20));
  await store.appendRecord(say("three"));
  await store.appendRecord(say("four"));
  await done;

  assert.deepEqual(seen, ["one", "two", "three", "four"], "watch must deliver backlog then live, in order");
  console.log("✅ watch: catches up on the backlog, then follows new appends in order");
}

async function watchResumesFromACursor(): Promise<void> {
  const store = new MemoryStore();
  const first = await store.appendRecord({ type: "custom", name: "probe", data: "skipped" });
  await store.appendRecord({ type: "custom", name: "probe", data: "wanted" });

  const controller = new AbortController();
  const seen: string[] = [];
  for await (const stored of watchRecordsByPolling(store, { after: first, signal: controller.signal, pollMs: 5 })) {
    seen.push((stored.record as { data: string }).data);
    controller.abort();
  }
  assert.deepEqual(seen, ["wanted"], "a cursor must skip what was already consumed");
  console.log("✅ watch: resumes after a cursor without replaying consumed records");
}

await watchDeliversAppendsAndCatchesUp();
await watchResumesFromACursor();
console.log("\nWATCH E2E PASS");
