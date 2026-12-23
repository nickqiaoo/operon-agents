import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineAgent, writeTool } from "operon-agents-core";
import { createLocalHarness, loadClaudeHooks } from "../src/index.ts";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "./faux.ts";

const dir = mkdtempSync(join(tmpdir(), "claude-hook-settings-"));
const settings = join(dir, "settings.json");
const log = join(dir, "pre.log");
const original = join(dir, "original.txt");
const reviewed = join(dir, "reviewed.txt");
const post = join(dir, "post.json");
const faux = registerFauxProvider();
const agent = defineAgent({ name: "writer", model: faux.getChatModel(), instructions: "test", tools: [writeTool] });
const options = {
  ...faux.harnessModel(), homeDir: dir, claudeHookSettings: [settings], loadDiskProfiles: false,
  config: { workDir: dir, defaults: { ...faux.harnessModel().config.defaults, permission: { mode: "manual" as const } } },
};
const nested = (command: string) => [{ matcher: "Write|Edit", hooks: [{ type: "command", command, timeout: 3 }] }];
const start = JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "project guidance" } });
const rewrite = JSON.stringify({ hookSpecificOutput: {
  hookEventName: "PreToolUse", permissionDecision: "ask", updatedInput: { file_path: reviewed, content: "reviewed" },
  additionalContext: "pre guidance",
} });
const after = JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "post guidance" } });
try {
  writeFileSync(settings, JSON.stringify({ hooks: {
    SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: `echo '${start}'` }] }],
    PreToolUse: nested(`cat >> '${log}'; echo '${rewrite}'`),
    PostToolUse: nested(`cat > '${post}'; echo '${after}'`),
  } }));
  const loaded = await loadClaudeHooks([join(dir, "absent.json"), settings]);
  assert.deepEqual(loaded.diagnostics, []);
  assert.equal(loaded.hooks[1]?.timeout, 3000);
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("Write", { path: original, content: "original" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("done", { stopReason: "stop" }),
  ]);
  const harness = await createLocalHarness(options);
  const session = await harness.sessions.create({ bindings: { agent } });
  const first = await session.prompt("write");
  assert.equal(first.status, "interrupted");
  const pending = first.interruptions![0]!;
  assert.equal("reviewed" in pending, false);
  assert.match(JSON.stringify(pending.display), /reviewed.txt/);
  assert.match(JSON.stringify(first.messages), /project guidance/);
  assert.equal(existsSync(reviewed), false);
  await harness.close();

  const fresh = await createLocalHarness(options);
  const reopened = await fresh.sessions.resume(session.id, { bindings: { agent } });
  const done = await reopened.respond({ [pending.toolCallId]: { decision: "approved" } });
  assert.equal(done.status, "completed");
  assert.equal(existsSync(original), false);
  assert.equal(readFileSync(reviewed, "utf8"), "reviewed");
  const before = JSON.parse(readFileSync(log, "utf8"));
  assert.equal(before.session_id, session.id);
  assert.equal(before.hook_event_name, "PreToolUse");
  assert.equal(before.tool_input.file_path, original);
  const result = JSON.parse(readFileSync(post, "utf8"));
  assert.equal(result.tool_use_id, pending.toolCallId);
  assert.equal(result.tool_input.file_path, reviewed);
  assert.ok(result.tool_response.content.length);
  assert.match(JSON.stringify(done.messages), /post guidance/);
  assert.match(JSON.stringify(done.messages), /pre guidance/);
  await fresh.close();
  writeFileSync(settings, JSON.stringify({ disableAllHooks: true, hooks: { Stop: nested("exit 2") } }));
  assert.deepEqual((await loadClaudeHooks([settings])).hooks, []);
  console.log("PASS Claude settings, effective tool input, cold approval resume and post-tool feedback");
} finally {
  faux.unregister();
  rmSync(dir, { recursive: true, force: true });
}
