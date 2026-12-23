import assert from "node:assert/strict";
import { fauxAssistantMessage, registerFauxProvider, openTestSession, testRunner } from "./faux.ts";
import { defineAgent, type Capability, MemoryStore } from "../index.ts";

const faux = registerFauxProvider();
const agent = defineAgent({ name: "main", model: faux.getChatModel()!, instructions: "test" });
const store = new MemoryStore();
const runner = testRunner({});
const calls: string[] = [];
let refuse = true;
const make = (name: string): Capability => ({
  name,
  openSession: () => void calls.push("open " + name),
  closeSession: () => void calls.push("close " + name),
  start: () => void calls.push("start " + name),
  stop: () => void calls.push("stop " + name),
  hooks: { beforeRun: async () => {
    if (refuse) throw new Error("beforeRun failed");
  } },
});
const session = await openTestSession({ capabilities: [make("first"), make("second")], store });
try {
  assert.equal("attachCapability" in session, false);
  assert.equal("detachCapability" in session, false);
  await assert.rejects(runner.run(agent, "blocked", { session }), /beforeRun failed/);
  assert.deepEqual(calls, ["open first", "open second", "start first", "start second", "stop second", "stop first"]);
  refuse = false;
  faux.setResponses([fauxAssistantMessage("yes", { stopReason: "stop" })]);
  assert.equal((await runner.run(agent, "next", { session })).output, "yes");
} finally {
  await session.close();
  faux.unregister();
}
assert.deepEqual(calls.slice(-4), ["stop second", "stop first", "close second", "close first"]);
console.log("Fixed session capabilities and run rollback passed");
