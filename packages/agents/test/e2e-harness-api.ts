/**
 * What the public surface promises about misuse: a mistake is refused where it is made, not
 * dropped or found out later.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "./faux.ts";
import { defineAgent, DiskSessionRepository, SessionInterruptedError, writeTool } from "operon-agents-core";
import { createHarness, HarnessConfigError, type ExtensionDefinition } from "../src/index.ts";
import { localHarnessOptions } from "../src/advanced.ts";

const root = mkdtempSync(join(tmpdir(), "harness-api-"));
const faux = registerFauxProvider();
const base = { ...faux.harnessModel() };

async function readiness() {
  const good = createHarness({ ...base, infrastructure: async () => ({}) });
  await good.ready();
  await good.close();

  const broken = createHarness({ ...base, infrastructure: async () => { throw new Error("database offline"); } });
  await assert.rejects(broken.ready(), /database offline/);
  await assert.rejects(broken.sessions.create(), /database offline/);
  await broken.close().catch(() => undefined);

  const service: ExtensionDefinition = { id: "slow", harness: async () => { throw new Error("service refused"); } };
  const failing = createHarness({ ...base, extensions: [service] });
  await assert.rejects(failing.ready(), /service refused/);
  await failing.close().catch(() => undefined);
}

async function idleTimeoutNeedsTheHarness() {
  // A type error too; this is what a JavaScript caller, or a widened options object, gets.
  const options = { homeDir: join(root, "home"), sessionIdleTimeoutMs: 1000 };
  await assert.rejects(localHarnessOptions(options as Omit<typeof options, "sessionIdleTimeoutMs">), HarnessConfigError);
}

async function interruptedPrompts() {
  const file = join(root, "approved.txt");
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("Write", { path: file, content: "x" }), { stopReason: "toolUse" }),
  ]);
  const harness = createHarness({
    ...base,
    infrastructure: () => ({ sessionRepository: new DiskSessionRepository(join(root, "sessions")) }),
    config: { workDir: root, defaults: { ...base.config.defaults, permission: { mode: "manual" } } },
  });
  try {
    const session = await harness.sessions.create({
      bindings: { agent: defineAgent({ name: "writer", model: faux.getChatModel()!, tools: [writeTool] }) },
    });
    assert.equal((await session.prompt("write")).status, "interrupted");
    // The stream has no reader yet, so the refusal has to come from the call itself.
    assert.throws(() => session.promptStream("next"), SessionInterruptedError);
    await assert.rejects(session.prompt("next"), SessionInterruptedError);
  } finally { await harness.close(); }
}

async function extensionOptions() {
  // The new session takes this one's directory; asking for another must not be ignored.
  const misplaced = { title: "child", workDir: "/elsewhere" };
  const seen: { child?: string; created?: string; forked?: string } = {};
  const spawner: ExtensionDefinition = {
    id: "spawner",
    session(api) {
      let done = false;
      api.on("run.settled", async ({ actions }) => {
        if (done) return;
        done = true;
        seen.child = (await actions.createSession({ title: "child" })).id;
        seen.created = await actions.createSession(misplaced).then(() => "accepted", String);
        seen.forked = await actions.forkSession(misplaced).then(() => "accepted", String);
      });
    },
  };
  const harness = createHarness({
    ...base,
    infrastructure: () => ({ sessionRepository: new DiskSessionRepository(join(root, "extension-sessions")) }),
    extensions: [spawner],
  });
  try {
    faux.setResponses([fauxAssistantMessage("done", { stopReason: "stop" })]);
    const session = await harness.sessions.create({ workDir: root });
    await session.prompt("go");
    assert.ok(seen.child !== undefined && seen.child !== session.id);
    assert.match(seen.created!, /unknown option "workDir"/);
    assert.match(seen.forked!, /unknown option "workDir"/);
  } finally { await harness.close(); }
}

try {
  await readiness();
  await idleTimeoutNeedsTheHarness();
  await interruptedPrompts();
  await extensionOptions();
  console.log("PASS readiness, option checks and immediate refusal of prompts");
} finally {
  faux.unregister();
  rmSync(root, { recursive: true, force: true });
}
