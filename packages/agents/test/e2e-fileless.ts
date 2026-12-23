import { z } from "zod";
import assert from "node:assert/strict";
import { defineAgent, defineTool, NullEnvironment } from "operon-agents-core";
import { createHarness, type ExtensionDefinition } from "../src/index.ts";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "./faux.ts";

class Fileless extends NullEnvironment {
  readonly attempts: string[] = [];
  override async readBytes(path: string): Promise<never> { this.attempts.push(path); throw new Error("unexpected read"); }
  override async fileInfo(path: string): Promise<never> { this.attempts.push(path); throw new Error("unexpected stat"); }
  override async listDir(path: string): Promise<never> { this.attempts.push(path); throw new Error("unexpected scan"); }
}

const environment = new Fileless();
const faux = registerFauxProvider();
const calls: string[] = [];
const closed: string[] = [];
const seen = new Map<string, unknown>();
const extension = (id: string): ExtensionDefinition => ({
  id,
  session(api) {
    api.on("session.start", async ({ state }) => {
      seen.set(id, await state.get("owner"));
      await state.set("owner", id);
    });
    api.on("model.request", ({ request }) => {
      calls.push(id);
      if (request.tools?.some((t) => /^(Read|Write|Bash|Glob|Grep|Edit)(File)?$/i.test(t.name))) calls.push("file tool");
    });
    api.expose({ id });
    return () => { closed.push(id); };
  },
});
const model = faux.harnessModel();
const harness = createHarness({
  ...model,
  config: { ...model.config, policy: { strictIsolation: true } },
  extensions: [
    extension("first"),
    { id: "timeout", timeoutMs: 15, session: () => new Promise(() => {}) },
    { id: "broken", session(api) { api.on("model.request", () => { throw new Error("observer"); }); } },
    extension("last"),
  ],
});
try {
  faux.setResponses([fauxAssistantMessage("ok", { stopReason: "stop" })]);
  const session = await harness.sessions.create({ bindings: { environment: () => environment } });
  assert.deepEqual(session.attachedExtensionIds(), ["first", "broken", "last"]);
  assert.equal(seen.get("last"), null);
  assert.equal((await session.prompt("hello")).output, "ok");
  assert.deepEqual(calls, ["first", "last"]);
  await session.detachExtension("first");
  assert.equal(session.core.service("first"), undefined);
  await session.attachExtension(extension("first"));
  assert.equal(seen.get("first"), "first");
  assert.deepEqual(session.extensionHandle("first"), { id: "first" });
  await session.close();
  assert.deepEqual(closed, ["first", "first", "last"]);
  assert.deepEqual(environment.attempts, []);
  console.log("PASS fileless profile and isolated by-value extensions");
} finally {
  await harness.close();
  faux.unregister();
}

for (const terminal of ["guardrail", "limit"]) {
  const provider = registerFauxProvider();
  const model = provider.harnessModel();
  const harness = createHarness({
    ...model,
    config: { defaults: { ...model.config.defaults, permission: { mode: "manual" } }, policy: { strictIsolation: true } },
  });
  try {
    const demo = defineTool({ name: "demo", description: "demo", parameters: z.object({}), execute: () => "done" });
    const agent = defineAgent({
      name: "demo-agent", instructions: "test", model: provider.getChatModel(), tools: [demo],
      maxStepsPerTurn: terminal === "limit" ? 1 : 5,
      guardrails: { output: [{ name: "check", execute: ({ output }) => ({ tripwireTriggered: output === "blocked" }) }] },
    });
    const session = await harness.sessions.create({ bindings: { environment, agent } });
    provider.setResponses([
      fauxAssistantMessage(fauxToolCall("demo", {}), { stopReason: "toolUse" }),
      ...(terminal === "limit" ? [] : [fauxAssistantMessage("blocked", { stopReason: "stop" })]),
      fauxAssistantMessage("ready", { stopReason: "stop" }),
    ]);
    const result = await session.prompt("pause");
    assert.equal(result.status, "interrupted");
    const resume = session.respond({ [result.interruptions[0]!.approvalId]: { decision: "approved" } });
    if (terminal === "limit") {
      await assert.rejects(resume, /max steps exceeded/);
    } else {
      const blocked = await resume;
      assert.equal(blocked.status, "guardrail_blocked");
      assert.equal(blocked.executionUsage?.modelCalls, 2);
      assert.ok(blocked.usage.totalTokens > 0);
    }
    assert.deepEqual(await session.pendingInterruptions(), []);
    assert.equal(session.status.state, "idle");
    assert.equal((await session.prompt("next")).output, "ready");
    assert.deepEqual(environment.attempts, []);
    console.log("PASS resume terminal", terminal);
  } finally {
    await harness.close();
    provider.unregister();
  }
}
