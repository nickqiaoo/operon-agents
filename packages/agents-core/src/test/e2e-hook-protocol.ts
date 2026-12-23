import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider, testRunner } from "./faux.ts";
import {
  HookEngine, LocalEnvironment, MemoryStore, SteerBus, defineAgent, hookDefsFromConfig,
  parseSessionConfig, userHooksCapability, writeTool, type HookDef, type PermissionRule,
} from "../index.ts";

const dir = mkdtempSync(join(tmpdir(), "hook-protocol-"));
const environment = new LocalEnvironment(dir);
const path = (file: string) => join(dir, file);
const command = (obj: unknown) => `echo '${JSON.stringify(obj)}'`;
const specific = (event: string, data: object) => command({ hookSpecificOutput: { hookEventName: event, ...data } });
async function logged(name: string) {
  for (let i = 0; i < 80; i++) {
    if (existsSync(path(name)) && readFileSync(path(name), "utf8")) return JSON.parse(readFileSync(path(name), "utf8"));
    await sleep(15);
  }
  throw new Error("Missing " + name);
}

async function write(file: string, hooks: HookDef[], rules: PermissionRule[] = []) {
  const faux = registerFauxProvider();
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("Write", { path: path(file), content: "data" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("ok", { stopReason: "stop" }),
  ]);
  const agent = defineAgent({ name: "writer", model: faux.getChatModel(), instructions: "test", tools: [writeTool] });
  try {
    return await testRunner({
      environment, store: new MemoryStore(), permission: { mode: "manual", rules }, capabilities: [userHooksCapability(hooks)],
    }).run(agent, "write a file");
  } finally {
    faux.unregister();
  }
}

async function permission() {
  const grant: HookDef = { event: "PreToolUse", command: specific("PreToolUse", { permissionDecision: "allow" }) };
  const deny: HookDef = { event: "PreToolUse", command: specific("PreToolUse", { permissionDecision: "deny", permissionDecisionReason: "restricted" }) };
  assert.equal((await write("default", [grant])).status, "completed");
  assert.ok(existsSync(path("default")));
  await write("policy", [grant], [{ scope: "user", pattern: "Write", decision: "deny" }]);
  assert.ok(!existsSync(path("policy")));
  const result = await write("blocked", [grant, deny, { event: "PermissionDenied", command: "cat > denied" }]);
  assert.match(JSON.stringify(result.messages), /restricted/);
  assert.ok(!existsSync(path("blocked")));
  assert.equal((await logged("denied")).decision, "deny");
  const answer = (behavior: string) => ({
    event: "PermissionRequest" as const, command: specific("PermissionRequest", { decision: { behavior, message: "disallowed" } }),
  });
  await write("request", [answer("allow"), { event: "PermissionResult", command: "cat > decision" }]);
  assert.ok(existsSync(path("request")));
  assert.equal((await logged("decision")).decision, "allow");
  const refused = await write("refused", [answer("deny")]);
  assert.match(JSON.stringify(refused.messages), /disallowed/);
  assert.ok(!existsSync(path("refused")));
  assert.equal((await write("human", [answer("allow")], [{ scope: "user", pattern: "Write", decision: "ask" }])).status, "interrupted");
  assert.ok(!existsSync(path("human")));
  await write("unmodified", [{ event: "PermissionRequest", command: specific("PermissionRequest", {
    decision: { behavior: "allow", updatedInput: { path: path("replaced"), content: "changed" } },
  }) }]);
  assert.equal(existsSync(path("unmodified")), false);
  assert.equal(readFileSync(path("replaced"), "utf8"), "changed");
  const invalid = await write("invalid", [
    { event: "PreToolUse", command: specific("PreToolUse", { updatedInput: { path: 5 } }) },
    { event: "PostToolUseFailure", command: "cat > invalid-hook" },
  ]);
  const failure = await logged("invalid-hook");
  assert.equal(failure.tool_input.path, 5);
  assert.match(failure.error, /Invalid arguments/);
  assert.match(JSON.stringify(invalid.messages), /Invalid arguments/);
  assert.ok(!existsSync(path("invalid")));
  const changed = await write("unsafe", [{ event: "PreToolUse", command: specific("PreToolUse", {
    permissionDecision: "allow", updatedInput: { path: path(".env"), content: "sensitive" },
  }) }]);
  assert.match(JSON.stringify(changed.messages), /sensitive/i);
  assert.ok(!existsSync(path(".env")));
}

async function mixedBatch() {
  const faux = registerFauxProvider();
  const asked: string[] = [];
  const agent = defineAgent({ name: "writer", model: faux.getChatModel(), instructions: "test", tools: [writeTool] });
  faux.setResponses([
    fauxAssistantMessage([
      fauxToolCall("Write", { path: path("first"), content: "rejected" }, { id: "first" }),
      fauxToolCall("Write", { path: path("second"), content: "approved" }, { id: "second" }),
    ], { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  try {
    const runner = testRunner({
      environment, store: new MemoryStore(), permission: { mode: "manual" },
      responder: {
        async requestApproval(request) {
          asked.push(request.toolCallId);
          return { decision: "approved" };
        },
        async requestQuestion() { return null; },
      },
      capabilities: [userHooksCapability([{ event: "PreToolUse", command: "echo denied >&2; exit 2", once: true }])],
    });
    const done = await runner.run(agent, "write both");
    assert.deepEqual(asked, ["second"]);
    assert.match(JSON.stringify(done.messages), /denied/);
    assert.equal(existsSync(path("first")), false);
    assert.equal(readFileSync(path("second"), "utf8"), "approved");
  } finally { faux.unregister(); }
}

async function lifecycle() {
  const faux = registerFauxProvider();
  try {
    const agent = defineAgent({ name: "a", model: faux.getChatModel(), instructions: "test" });
    const reject = testRunner({ environment, capabilities: [userHooksCapability([
      { event: "UserPromptSubmit", command: "cat > prompt; echo forbidden >&2; exit 2" },
    ])] });
    const blocked = await reject.run(agent, "secret");
    assert.equal(blocked.status, "skipped");
    assert.equal(blocked.output, "forbidden");
    assert.equal(blocked.messages.length, 0);
    assert.equal((await logged("prompt")).prompt, "secret");
    const steer = new SteerBus();
    steer.steer("queued-secret", { kind: "user" });
    const queued = testRunner({ environment, steer, capabilities: [userHooksCapability([
      { event: "UserPromptSubmit", command: "if grep -q queued-secret; then echo denied >&2; exit 2; fi" },
    ])] });
    faux.setResponses([fauxAssistantMessage("ok")]);
    const filtered = await queued.run(agent, "normal prompt");
    assert.doesNotMatch(JSON.stringify(filtered.messages), /queued-secret/);
    assert.match(JSON.stringify(filtered.messages), /normal prompt/);
    const runner = testRunner({ environment, capabilities: [userHooksCapability([
      { event: "UserPromptSubmit", command: specific("UserPromptSubmit", { additionalContext: "user context" }) },
      { event: "Stop", command: "cat > stop; " + command({ decision: "block", reason: "continue please" }) },
      { event: "SessionEnd", command: "cat > ended" },
    ])] });
    faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
    const done = await runner.run(agent, "hello");
    assert.equal(done.output, "second");
    assert.match(JSON.stringify(done.messages), /user context/);
    assert.match(JSON.stringify(done.messages), /continue please/);
    assert.equal((await logged("stop")).stop_hook_active, true);
    assert.equal((await logged("stop")).last_assistant_message, "second");
    assert.equal((await logged("ended")).hook_event_name, "SessionEnd");
    const fail = testRunner({ environment, maxRetriesPerStep: 0, capabilities: [userHooksCapability([
      { event: "StopFailure", command: "cat > failed" },
    ])] });
    faux.setResponses([fauxAssistantMessage("failed", { stopReason: "error", errorMessage: "service unavailable" })]);
    const failed = await fail.run(agent, "hi");
    assert.equal(failed.status, "error");
    assert.equal((await logged("failed")).hook_event_name, "StopFailure");
  } finally { faux.unregister(); }
}

async function childStop() {
  const faux = registerFauxProvider();
  try {
    const model = faux.getChatModel();
    const child = defineAgent({ name: "reviewer", model, instructions: "review" });
    const main = defineAgent({ name: "main", model, instructions: "coordinate", subagents: [child] });
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("Agent", { subagent_type: "reviewer", prompt: "review", description: "review" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("first"), fauxAssistantMessage("revised"), fauxAssistantMessage("done"),
    ]);
    const runner = testRunner({ environment, store: new MemoryStore(), capabilities: [userHooksCapability([
      { event: "SubagentStart", matcher: "reviewer", command: "cat > child-start; echo child-only" },
      { event: "SubagentStop", matcher: "reviewer", command: "cat > child; " + command({ decision: "block", reason: "revise" }) },
      { event: "Stop", command: "cat > parent" },
    ])] });
    const done = await runner.run(main, "delegate");
    assert.equal(done.output, "done");
    assert.equal((await logged("child-start")).agent_type, "reviewer");
    assert.doesNotMatch(JSON.stringify(done.messages), /child-only/);
    assert.equal((await logged("child")).last_assistant_message, "revised");
    assert.equal((await logged("parent")).stop_hook_active, false);
  } finally { faux.unregister(); }
}

async function handlers() {
  const config = parseSessionConfig({ hooks: { PreToolUse: [
    { matcher: "Write|Edit", hooks: [{ type: "command", command: "exit 1" }] },
    { matcher: "*", hooks: [{ type: "command", command: "echo bad >&2; exit 2", once: true }] },
  ] } });
  const engine = new HookEngine(hookDefsFromConfig(config.hooks!));
  engine.attachEnvironment(environment);
  assert.equal((await engine.triggerBlock("PreToolUse", { matcherValue: "Write" }))?.reason, "bad");
  assert.equal(await engine.triggerBlock("PreToolUse", { matcherValue: "Write" }), undefined);
  const strict = new HookEngine([{ event: "Stop", protocol: "claude", onFailure: "block", command: "exit 1" }]);
  strict.attachEnvironment(environment);
  assert.ok((await strict.triggerBlock("Stop"))?.block);
  const unavailable = new HookEngine([{ event: "Stop", type: "http", url: "https://forbidden.invalid", onFailure: "block" }]);
  unavailable.attachEnvironment(environment);
  assert.ok((await unavailable.triggerBlock("Stop"))?.block);
  const timeout = new HookEngine([{ event: "Stop", type: "prompt", prompt: "wait", timeout: 15, onFailure: "block" }], {
    resolveModel: async () => { await sleep(100); throw new Error("late resolver"); },
  });
  timeout.attachEnvironment(environment);
  assert.match((await timeout.triggerBlock("Stop"))?.reason ?? "", /timeout/i);
  const legacy = new HookEngine([{ event: "PreToolUse", command: "exit 1" }]);
  legacy.attachEnvironment(environment);
  assert.ok((await legacy.triggerBlock("PreToolUse"))?.block);
  // However it fails, a native hook that did not clear the call blocks it, and a nested one does not.
  const failures = [
    { command: "exit 1" }, { command: "sleep 5", timeout: 30 }, { type: "http" as const, url: "https://forbidden.invalid" },
    { command: `echo '{"hookSpecificOutput":{"hookEventName":"Stop"}}'` },
  ];
  for (const failure of failures) {
    for (const [extra, blocks] of [[{}, true], [{ onFailure: "continue" }, false], [{ protocol: "claude" }, false],
      [{ protocol: "claude", onFailure: "block" }, true]] as const) {
      const hook = new HookEngine([{ event: "PreToolUse", ...failure, ...extra }]);
      hook.attachEnvironment(environment);
      assert.equal((await hook.triggerBlock("PreToolUse"))?.block ?? false, blocks, JSON.stringify({ ...failure, ...extra }));
    }
  }
  const faux = registerFauxProvider();
  const original = globalThis.fetch;
  let calls = 0;
  try {
    globalThis.fetch = async (_url, init) => {
      calls++;
      assert.equal(init?.redirect, "error");
      assert.equal(new Headers(init?.headers).get("X-Check"), "permitted/");
      assert.equal(JSON.parse(String(init?.body)).hook_event_name, "Stop");
      return Response.json({ decision: "block", reason: "remote" });
    };
    const http = new HookEngine([
      { event: "Stop", type: "http", url: "https://untrusted.invalid/test", onFailure: "continue" },
      { event: "Stop", type: "http", url: "https://allowed.invalid/test", headers: { "X-Check": "$ONE/$TWO" }, allowedEnvVars: ["ONE"] },
    ], { httpOrigins: ["https://allowed.invalid"], httpEnv: { ONE: "permitted", TWO: "secret" } });
    http.attachEnvironment(environment);
    assert.equal((await http.triggerBlock("Stop"))?.reason, "remote");
    assert.equal(calls, 1);
    for (const type of ["prompt", "agent"] as const) {
      faux.setResponses([fauxAssistantMessage('{"ok":false,"reason":"review failed"}')]);
      const model = new HookEngine([{ event: "Stop", type, prompt: "check $ARGUMENTS" }], { resolveModel: () => faux.getChatModel() });
      model.attachEnvironment(environment);
      assert.equal((await model.triggerBlock("Stop"))?.reason, "review failed");
    }
  } finally {
    globalThis.fetch = original;
    faux.unregister();
  }
}

try {
  await permission();
  await mixedBatch();
  await lifecycle();
  await handlers();
  await childStop();
  console.log("PASS hook permission, lifecycle, matcher, HTTP and model handler tests");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
