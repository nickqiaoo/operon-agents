import assert from "node:assert/strict";
import { z } from "zod";
import { defineTool, MemorySessionRepository, type PermissionMode } from "operon-agents-core";
import { createServerHarness, SessionRepositoryNotFoundError } from "../src/index.ts";
import { fauxAssistantMessage, fauxToolCall, offeredTools, registerFauxProvider, type Context } from "./faux.ts";

// Each seed runs the same operations against a live session and one unloaded between
// operations (including halfway through an approval). No sleeps or network providers.
type Operation = "Submit" | "Private" | "compact" | "mode" | "model" | "fork" | "prompt";
function sequence(seed: number) {
  let state = seed;
  const next = () => state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  const options: Operation[] = ["Submit", "Private", "compact", "mode", "model", "fork", "prompt"];
  const ops: Operation[] = ["prompt", "Private", "Private", "Submit", "compact", "mode", "Submit", "model", "fork"];
  for (let i = 0; i < 14; i++) ops.push(options[next() % options.length]!);
  return ops.map((op) => ({ op, cold: next() % 3 !== 0, reject: next() % 5 === 0 }));
}

async function scenario(seed: number, unload: boolean) {
  const faux = registerFauxProvider({ provider: "faux", models: [{ id: "main" }, { id: "other" }] });
  const repository = new MemorySessionRepository();
  const trace: unknown[] = [];
  let reviews = 0;
  const tools = ["Submit", "Private"].map((name) => defineTool({
    name, description: name, parameters: z.object({}),
    execute: () => { trace.push(["ran", name]); return "success"; },
  }));
  const harness = await createServerHarness({
    ...faux.harnessModel(),
    infrastructure: () => ({ sessionRepository: repository }),
    resolveBindings: ({ session }) => ({ extraTools: tools, context: session.userId }),
    autoApprover: { classify: async () => { reviews++; return { decision: "allow" }; } },
    config: {
      defaults: { ...faux.harnessModel().config.defaults, permission: { mode: "manual" } },
      policy: { permission: { rules: [{ decision: "ask", scope: "user", pattern: "Submit" }] } },
    },
    extensions: [{ id: "test-summary", session(api) {
      api.on("compaction.before", () => ({ replacement: { summary: "Prior steps completed." } }));
    } }],
  });
  const alice = harness.sessions.asUser("alice");
  const other = harness.sessions.asUser("bob");
  try {
    let session = await alice.create();
    const reopen = async () => {
      const id = session.id;
      await alice.close(id);
      assert.equal(alice.get(id), undefined);
      await assert.rejects(other.resume(id), SessionRepositoryNotFoundError);
      session = await alice.resume(id);
      assert.equal(session.context, "alice");
    };
    const modes: PermissionMode[] = ["yolo", "auto", "manual"];
    let mode = 0;
    const requests = (request: Context) => {
      trace.push(["request", offeredTools(request), request.messages.map((message) => ({
        role: message.role, content: message.content,
        ...(message.role === "toolResult" ? { id: message.toolCallId, error: message.isError } : {}),
      }))]);
    };
    for (const [i, { op, cold, reject }] of sequence(seed).entries()) {
      if (unload && cold) await reopen();
      if (op === "fork") {
        const branch = await alice.fork(session.id);
        assert.equal(branch.userId, "alice");
        await session.close();
        session = branch;
      }
      if (op === "mode") await session.setPermissionMode(modes[mode++ % modes.length]!);
      if (op === "model") session.setModel(session.modelSetting === "faux/other" ? "faux/main" : "faux/other");
      if (op === "compact") session.compaction.request();
      const call = op === "Submit" || op === "Private";
      const done = (request: Context) => { requests(request); return fauxAssistantMessage("answer-" + i + " " + "x".repeat(200)); };
      faux.setResponses(call ? [(request) => {
        requests(request);
        return fauxAssistantMessage(fauxToolCall(op, {}, { id: "call-" + i }), { stopReason: "toolUse" });
      }, done] : [done]);
      trace.push([i, op, session.permissionMode, session.modelSetting]);
      let result = await session.prompt("instruction-" + i);
      if (op === "Submit" || i === 1) assert.equal(result.status, "interrupted", "missing approval at " + i);
      if (i === 2) assert.equal(result.status, "completed", "ordinary session grant lost");
      if (result.status === "interrupted") {
        if (unload) await reopen();
        const [pending] = await session.pendingInterruptions();
        assert.equal(pending?.toolName, op);
        trace.push(["approval", op]);
        result = await session.respond({ [pending!.approvalId]: reject && i > 2 ? { decision: "rejected" } : { decision: "approved", scope: "session" } });
      }
      assert.equal(result.status, "completed");
      if (op === "compact") assert.ok(result.messages.some((m) => JSON.stringify(m.content).includes("<context-summary>")));
      const root = session.snapshot().agents.find((agent) => agent.address === "main");
      assert.ok(root && root.messages.length);
      assert.deepEqual(root.messages.map((m) => m.content), result.messages.map((m) => m.content), "live projection drifted");
      trace.push(["projection", root.origins.map((origin) => origin?.kind), root.messages.map((m) => m.content)]);
    }
    assert.equal((await other.list()).length, 0);
    trace.push(["reviews", reviews]);
    return trace;
  } finally {
    await harness.close();
    faux.unregister();
  }
}

// A server may tighten policy between interruption and resume. A pre-existing
// session grant must not defeat a new host ask or a deny introduced while paused.
async function policyChange() {
  const faux = registerFauxProvider();
  const repository = new MemorySessionRepository();
  let calls = 0;
  let approvals = 0;
  const tool = defineTool({ name: "Submit", description: "Submit", parameters: z.object({}), execute: () => { calls++; return "ok"; } });
  const makeHarness = (decision?: "ask" | "deny") => createServerHarness({
    ...faux.harnessModel(),
    infrastructure: () => ({ sessionRepository: repository }),
    resolveBindings: () => ({ extraTools: [tool] }),
    config: {
      defaults: { ...faux.harnessModel().config.defaults, permission: { mode: "manual" } },
      policy: { permission: { rules: decision ? [{ decision, scope: "user", pattern: "Submit" }] : [] } },
    },
  });
  const submit = () => fauxAssistantMessage(fauxToolCall("Submit", {}), { stopReason: "toolUse" });
  const approve = async () => { approvals++; return { decision: "approved", scope: "session" } as const; };
  const first = await makeHarness();
  const session = await first.sessions.asUser("alice").create();
  const id = session.id;
  session.setApprovalHandler(approve);
  faux.setResponses([submit(), fauxAssistantMessage("done"), submit(), fauxAssistantMessage("done")]);
  await session.prompt("first");
  await session.prompt("again");
  assert.equal(approvals, 1);
  await first.close();

  const mandatory = await makeHarness("ask");
  const live = await mandatory.sessions.asUser("alice").resume(id);
  live.setApprovalHandler(approve);
  faux.setResponses([submit(), fauxAssistantMessage("done"), submit(), fauxAssistantMessage("done"), submit(), fauxAssistantMessage("done")]);
  await live.prompt("ask despite old grant");
  await live.setPermissionMode("yolo");
  await live.prompt("ask even in yolo");
  assert.equal(approvals, 3);
  assert.equal(calls, 4);
  live.setApprovalHandler(undefined);
  const paused = await live.prompt("durable approval");
  assert.equal(paused.status, "interrupted");
  await mandatory.close();

  const tightened = await makeHarness("deny");
  const reopened = await tightened.sessions.asUser("alice").resume(id);
  const resumed = await reopened.respond({ [paused.interruptions![0]!.approvalId]: { decision: "approved" } });
  assert.equal(resumed.status, "completed");
  assert.equal(calls, 4);
  assert.ok(resumed.messages.some((m) => m.role === "toolResult" && m.isError && JSON.stringify(m.content).includes("host permission")));
  await tightened.close();
  faux.unregister();
}

// The session may enter auto mode long after its bindings were built.
async function runtimeAutoMode() {
  const faux = registerFauxProvider();
  const tool = defineTool({ name: "Submit", description: "Submit", parameters: z.object({}), execute: () => "ok" });
  const repository = new MemorySessionRepository();
  const harness = await createServerHarness({
    ...faux.harnessModel(),
    infrastructure: () => ({ sessionRepository: repository }),
    resolveBindings: () => ({ extraTools: [tool] }),
    config: { defaults: { ...faux.harnessModel().config.defaults, permission: { mode: "manual", autoApproval: { twoStageMode: "fast" } } } },
  });
  try {
    const alice = harness.sessions.asUser("alice");
    let session = await alice.create();
    await session.setPermissionMode("auto");
    for (const cold of [false, true]) {
      if (cold) {
        await alice.close(session.id);
        session = await alice.resume(session.id);
      }
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("Submit", {}), { stopReason: "toolUse" }),
        fauxAssistantMessage("<block>no</block>"), fauxAssistantMessage("done"),
      ]);
      const result = await session.prompt("submit");
      assert.equal(result.status, "completed");
      assert.equal(result.executionUsage?.reviewCalls, 1);
    }
  } finally {
    await harness.close();
    faux.unregister();
  }
}

await runtimeAutoMode();
await policyChange();

for (const seed of [19, 20261219, 0x51a7]) {
  const live = await scenario(seed, false);
  const cold = await scenario(seed, true);
  assert.equal(live.length, cold.length);
  for (const [i, entry] of live.entries()) assert.deepEqual(cold[i], entry, "seed " + seed + " diverges at trace entry " + i);
}
console.log("Server session sequences passed for three seeds, live and cold");
