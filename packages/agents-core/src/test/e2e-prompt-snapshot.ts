/** Prompt snapshots in a store: the same bytes come back, and equal contents are kept once. */
import assert from "node:assert/strict";
import { PromptSnapshots, type PromptSnapshot } from "../agent/prompt-snapshot.ts";
import type { SessionStore } from "../store/index.ts";

const state = new Map<string, unknown>();
/** Like Postgres `jsonb`: an object comes back with its keys in another order. */
const reorder = (value: unknown): unknown => value === null || typeof value !== "object" ? value
  : Array.isArray(value) ? value.map(reorder)
  : Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.length - b.length || (a < b ? -1 : 1)).map(([key, item]) => [key, reorder(item)]));
const writes: string[] = [];
const store = {
  getState: async (key: string) => state.get(key) ?? null,
  putState: async (key: string, value: unknown) => { writes.push(key); state.set(key, reorder(JSON.parse(JSON.stringify(value)))); },
} as unknown as SessionStore;

const snapshot = (): PromptSnapshot => ({
  system: { inputs: { date: "2026-01-01", files: [] }, digest: "d" },
  tools: [{ name: "Read", description: "Read.", parameters: { type: "object", properties: { path: { type: "string" }, a: { type: "number" } } } }],
  compactedAt: 7,
});

const snapshots = new PromptSnapshots(store);
assert.equal(await snapshots.load("main"), undefined);
await snapshots.save("main", snapshot());
assert.equal(JSON.stringify(await new PromptSnapshots(store).load("main")), JSON.stringify(snapshot()));

// A hundred subagents that start alike add one small entry each.
writes.length = 0;
for (let i = 0; i < 100; i++) await snapshots.save(`main/${i}`, snapshot());
assert.equal(writes.filter((key) => key.includes("content")).length, 0);
assert.equal(state.size, 103);

// A reopened session that adds a tool writes the list, not the prompt.
const reopened = new PromptSnapshots(store);
const loaded = (await reopened.load("main"))!;
writes.length = 0;
await reopened.save("main", { ...loaded, tools: [...loaded.tools!, { name: "Grep", description: "", parameters: {} }] });
assert.equal(writes.length, 2);

// Contents that are gone or unreadable count as no snapshot.
for (const key of [...state.keys()]) if (key.includes("content")) state.delete(key);
assert.equal(await new PromptSnapshots(store).load("main"), undefined);
console.log("✅ prompt snapshots");
