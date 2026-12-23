import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { defineAgent, type HookEngine, writeTool } from "operon-agents-core";
import { createHarness, createLocalHarness, type HarnessSession } from "../src/index.ts";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "./faux.ts";

const dir = mkdtempSync(join(tmpdir(), "hooks-reload-"));
const path = (name: string) => join(dir, name);
const project = path("settings.json");
const local = path(".claude/settings.local.json");
const faux = registerFauxProvider();
const agent = defineAgent({ name: "writer", model: faux.getChatModel(), instructions: "test", tools: [writeTool] });
const options = {
  ...faux.harnessModel(), homeDir: dir, loadDiskProfiles: false,
  config: { workDir: dir, defaults: { ...faux.harnessModel().config.defaults, permission: { mode: "yolo" as const } } },
};
const engine = (session: HarnessSession) => session.core.requireService<HookEngine>("user-hooks");
const group = (command: string, matcher = "*") => [{ matcher, hooks: [{ type: "command", command }] }];
const document = (hooks: object) => JSON.stringify({ hooks });
const block = (reason: string) => `echo '${reason}' >&2; exit 2`;
async function until(label: string, ok: () => boolean) {
  for (let i = 0; i < 160; i++) {
    if (ok()) return;
    await sleep(50);
  }
  assert.fail("Timed out waiting for " + label);
}

async function programmatic() {
  const harness = createHarness({ config: options.config, modelManager: options.modelManager });
  try {
    const session = await harness.sessions.create({ bindings: { agent } });
    const once = { event: "UserPromptSubmit" as const, command: "echo hit >> once", once: true };
    session.updateHooks([once, { event: "UserPromptSubmit", command: block("first") }]);
    assert.equal((await session.prompt("test")).output, "first");
    session.updateHooks([{ ...once }, { event: "UserPromptSubmit", command: block("second") }]);
    assert.throws(() => session.updateHooks([{ event: "Stop", command: "" }]));
    assert.equal((await session.prompt("test")).output, "second");
    assert.equal(readFileSync(path("once"), "utf8"), "hit\n");
    session.updateHooks([{ event: "Stop", command: "echo A" }, { event: "Stop", command: "echo B" }]);
    const inFlight = engine(session).trigger("Stop");
    session.updateHooks([{ event: "Stop", command: "echo C" }]);
    assert.match(await inFlight, /A\s+B/);
    assert.equal((await engine(session).trigger("Stop")).trim(), "C");
    session.updateHooks([]);
    assert.equal(engine(session).has("Stop"), false);
    await session.close();
    assert.throws(() => session.updateHooks([]), /closed/i);
  } finally { await harness.close(); }
}

async function live() {
  const logs: string[] = [];
  let beforeModel: (() => Promise<void>) | undefined;
  writeFileSync(project, document({
    ConfigChange: group("cat > gate; exit 2", "project_settings"),
    UserPromptSubmit: group(block("old")),
  }));
  const harness = await createLocalHarness({
    ...options, claudeHookSettings: [project, local], watchSettings: true,
    extensions: [{
      id: "hook-reload-test",
      session(api) { api.on("model.request", async () => { await beforeModel?.(); }); },
    }],
    logger: { log: (_, message) => { logs.push(message); } },
    hooks: [{ event: "SessionStart", command: "echo started >> starts" }],
  });
  const fixed = await createLocalHarness({ ...options, claudeHookSettings: [project] });
  try {
    const held = await harness.sessions.create({ bindings: { agent } });
    const frozen = await fixed.sessions.create({ bindings: { agent } });
    assert.equal((await held.prompt("before")).output, "old");
    // Old gate cannot be removed by the file change it reviews.
    writeFileSync(path("tmp"), document({
      UserPromptSubmit: group(block("new")),
      SessionStart: group("echo changed >> starts"),
    }));
    renameSync(path("tmp"), project);
    await until("veto", () => logs.some((s) => s.includes("ConfigChange blocked")));
    const gate = JSON.parse(readFileSync(path("gate"), "utf8"));
    assert.equal(gate.source, "project_settings");
    assert.equal(gate.file_path, project);
    assert.equal(gate.session_id, held.id);
    assert.equal((await held.prompt("after")).output, "old");
    const live = await harness.sessions.create({ bindings: { agent } });
    assert.equal((await live.prompt("after")).output, "new");
    live.updateHooks([{ event: "ConfigChange", matcher: "local_settings", command: "cat > local-gate; echo '{\"decision\":\"block\"}'" }]);
    mkdirSync(path(".claude"));
    writeFileSync(local, document({ PostToolUse: group("echo observed", "Write") }));
    await until("session-specific local gate", () => engine(held).has("PostToolUse") && logs.some((s) => s.includes("blocked") && s.includes(local)));
    assert.equal(engine(live).has("PostToolUse"), false);
    assert.equal(JSON.parse(readFileSync(path("local-gate"), "utf8")).source, "local_settings");
    assert.equal((await held.prompt("unrelated local change")).output, "old");
    await held.close();
    live.updateHooks([{ event: "Notification", command: "echo notification" }]);
    writeFileSync(project, "{");
    await until("bad JSON", () => logs.some((s) => s.includes("Invalid JSON")));
    assert.equal((await live.prompt("broken")).output, "new");
    writeFileSync(project, document({ PreToolUse: [{ hooks: [null] }] }));
    await until("malformed handler", () => logs.some((s) => s.includes("Invalid PreToolUse hook")));
    assert.equal((await live.prompt("still broken")).output, "new");
    writeFileSync(project, document({ PreToolUse: group(block("denied"), "Write") }));
    await until("corrected file", () => engine(live).has("PreToolUse"));
    assert.equal(engine(live).has("PostToolUse"), false);
    assert.equal(engine(live).has("Notification"), true);
    assert.equal((await frozen.prompt("watch off")).output, "old");
    // Delete the file after the first Write, while the very same turn is in progress.
    let requests = 0;
    beforeModel = async () => {
      if (++requests !== 2) return;
      unlinkSync(project);
      await until("removal", () => !engine(live).has("PreToolUse"));
    };
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("Write", { path: path("denied"), content: "data" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("Write", { path: path("allowed"), content: "data" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("done", { stopReason: "stop" }),
    ]);
    assert.equal((await live.prompt("write twice")).status, "completed");
    assert.equal(existsSync(path("denied")), false);
    assert.equal(readFileSync(path("allowed"), "utf8"), "data");
    assert.equal(readFileSync(path("starts"), "utf8"), "started\nstarted\nchanged\n");
    assert.equal(logs.filter((s) => s.includes("ConfigChange blocked")).length, 2);
  } finally {
    await fixed.close();
    await harness.close();
  }
}

try {
  await programmatic();
  await live();
  console.log("PASS hot reload, veto isolation, invalid edits, once and in-flight snapshots");
} finally {
  faux.unregister();
  rmSync(dir, { recursive: true, force: true });
}
