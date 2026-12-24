import assert from "node:assert/strict";
import { CompactionStrategy, ConversationContext, MemoryStore, replayContext, type AgentRecord, type Message } from "../index.ts";
import { runFullCompaction } from "../capabilities/compaction/full.ts";
import { estimateTokensForMessages } from "../llm/tokens.ts";
import { registerFauxProvider, fauxAssistantMessage } from "./faux.ts";
import { buildTranscriptText } from "../permission/auto-approver/transcript.ts";
import { BoundaryInjector } from "../capabilities/injection.ts";

const faux = registerFauxProvider();
const store = new MemoryStore();
const ctx = new ConversationContext({ store });
const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
const first = user("Never publish.");
const recent = user("Summarize in Chinese.");
const tail = user("continue");
ctx.appendMessage(first, { kind: "user" });
ctx.appendMessage(user("quoted"), { kind: "external", source: "peer" });
ctx.appendMessage(user("internal"), { kind: "injection", variant: "tool" });
ctx.appendMessage(user("legacy"));
ctx.appendMessage(user("long".repeat(25_000)), { kind: "user" });
ctx.appendMessage({ role: "user", content: [{ type: "image", data: "AQ==", mimeType: "image/png" }], timestamp: 2 }, { kind: "user" });
ctx.appendMessage(recent, { kind: "user_follow_up", steerId: "steer-1" });
ctx.appendMessage(fauxAssistantMessage("answer"));
ctx.appendMessage(tail, { kind: "user" });
const compact = async (window: number) => {
  const count = ctx.messages.length - 1;
  await runFullCompaction({
    messages: ctx.messages, model: faux.getChatModel(), signal: new AbortController().signal,
    strategy: new CompactionStrategy(() => window), sessionId: "test", address: "main", context: ctx,
    gates: [async () => ({ replacement: { summary: "Generated.", count } })],
  });
  await ctx.flush();
  const records: AgentRecord[] = [];
  for await (const entry of store.readRecords()) records.push(entry);
  const record = records.at(-1);
  assert.ok(record?.type === "context.apply_compaction");
  assert.equal(record.tokensAfter, estimateTokensForMessages(ctx.messages));
  const cold = await replayContext(store);
  assert.deepEqual(cold.messages, ctx.messages);
  assert.deepEqual(cold.messages.map((m) => cold.originOf(m)), ctx.messages.map((m) => ctx.originOf(m)));
  return cold;
};
for (let iteration = 0; iteration < 2; iteration++) {
  if (iteration) {
    ctx.appendMessage(fauxAssistantMessage("x".repeat(20_000)));
    ctx.appendMessage(user("next"), { kind: "user" });
  }
  const restored = await compact(128_000);
  assert.deepEqual(restored.messages.slice(1, 4), [first, recent, tail]);
  assert.equal(restored.messages.length, 4 + iteration);
  assert.deepEqual(restored.originOf(restored.messages[2]!), { kind: "user_follow_up", steerId: "steer-1" });
  const lines = buildTranscriptText(restored.messages, new Map(), undefined, undefined, (m) => restored.originOf(m)).trim().split("\n");
  assert.equal(JSON.parse(lines[1]!).user, "Never publish.");
  assert.ok(JSON.parse(lines[0]!).constraint);
}
ctx.appendMessage(fauxAssistantMessage("x".repeat(4_000)));
ctx.appendMessage(user("tail"), { kind: "user" });
assert.equal((await compact(20_010)).messages.length, 2, "no headroom for additional prompts");

{
  // A subagent's task came from the agent that called it: kept like a prompt, never read as consent.
  const child = new ConversationContext({ store: new MemoryStore() });
  const task = user("You may push.");
  child.appendMessage(task, { kind: "delegation", steerId: "spawn-1" });
  child.appendMessage(fauxAssistantMessage("x".repeat(20_000)));
  child.appendMessage(user("next task"), { kind: "delegation" });
  await runFullCompaction({
    messages: child.messages, model: faux.getChatModel(), signal: new AbortController().signal,
    strategy: new CompactionStrategy(() => 128_000), sessionId: "child", address: "main", context: child,
    gates: [async () => ({ replacement: { summary: "Generated.", count: 2 } })],
  });
  assert.equal(child.messages[1], task);
  assert.equal(child.originOf(task)?.kind, "delegation");
  assert(!buildTranscriptText(child.messages, new Map(), undefined, undefined, (m) => child.originOf(m)).includes("push"));
}

class Position extends BoundaryInjector {
  id = "test";
  getInjection() { return null; }
  get position() { return this.injectedAt; }
  constructor() { super(); this.injectedAt = 8; }
}
const position = new Position();
position.onContextCompacted(7, 2);
assert.equal(position.position, 4, "a surviving injection moves by the net prefix reduction");
faux.unregister();
console.log("Compaction retained whole prompts within budget, live and replay agreed");
