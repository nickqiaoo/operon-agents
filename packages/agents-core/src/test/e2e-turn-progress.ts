import assert from "node:assert/strict";
import { z } from "zod";
import { fauxAssistantMessage as assistant, fauxToolCall, registerFauxProvider, testRunner, openTestSession } from "./faux.ts";
import {
  defineAgent, defineTool, emptyUsage, getInterruptionState, goalCapability, INTERRUPTION_STATE_KEY,
  ListenerSink, MemoryStore, type AgentEvent, type RunResult,
} from "../index.ts";

import { ExecutionBudget } from "../conversation/turn.ts";

// Turn setup can run user code. Both failure and cancellation must close the
// turn before the next prompt is allowed to observe it.
for (const cancelled of [false, true]) {
  const faux = registerFauxProvider();
  const controller = new AbortController();
  const events = new ListenerSink();
  const log: AgentEvent[] = [];
  events.subscribe(event => { log.push(event); });
  const session = await openTestSession({ events, store: new MemoryStore() });
  const agent = defineAgent({
    name: "setup", model: faux.getChatModel(), instructions: async () => {
      if (cancelled) controller.abort();
      throw new Error("instructions unavailable");
    },
  });
  try {
    await assert.rejects(testRunner().run(agent, "hello", { session, signal: controller.signal }), /instructions unavailable/);
    await session.flushEvents();
    const started = log.filter(event => event.type === "turn.started");
    const ended = log.filter(event => event.type === "turn.ended");
    assert.equal(started.length, 1);
    assert.equal(ended.length, 1);
    assert.equal(started[0]!.turnId, ended[0]!.turnId);
    assert.equal(ended[0]!.reason, cancelled ? "cancelled" : "failed");
    assert.equal(ended[0]!.error, cancelled ? undefined : "instructions unavailable");
    assert.equal(session.steer.activeTurn, null);
    assert(!log.some(event => event.type === "turn.step.started"));
  } finally { await session.close(); faux.unregister(); }
}

{
  const parent = new ExecutionBudget(10);
  parent.count("modelCalls");
  const child = new ExecutionBudget(10);
  child.count("modelCalls", 2);
  child.recordReview(emptyUsage());
  const prior = child.snapshot();
  parent.chargeChild(prior);
  assert.equal(parent.snapshot().modelCalls, 4);
  child.count("modelCalls");
  child.recordReview(emptyUsage());
  parent.chargeChild(child.snapshot(), prior);
  assert.equal(parent.snapshot().modelCalls, 6);
  assert.equal(parent.snapshot().reviewCalls, 2);
}

for (const scenario of ["live-limit", "durable-limit", "guardrail", "ordinary", "live", "changed", "changed-mcp", "changed-after-input", "cancel-approval"]) {
  const faux = registerFauxProvider();
  const store = new MemoryStore();
  const events = new ListenerSink();
  const log: AgentEvent[] = [];
  events.subscribe((e) => void log.push(e));
  const controller = new AbortController();
  const live = scenario.startsWith("live") || scenario === "cancel-approval";
  const session = await openTestSession({
    events, store, permission: { mode: "manual" },
    capabilities: [goalCapability()],
    responder: live ? { requestApproval: async () => {
      if (scenario === "cancel-approval") controller.abort();
      return { decision: "approved" };
    } } : undefined,
  });
  const runner = testRunner();
  let version = 1;
  const runs: number[] = [];
  const name = scenario === "changed-mcp" ? "mcp__example__demo" : "demo";
  const tool = defineTool({
    name, description: "test", parameters: z.object({}),
    resolve: () => ({
      approvalRule: "demo(v" + version + ")",
      run: async (ctx) => {
        runs.push(version);
        if (scenario === "changed-after-input" && !ctx.resumed) ctx.suspend({ kind: "confirm" });
        return { content: [{ type: "text", text: "ok" }] };
      },
    }),
  });
  faux.setResponses([
    assistant(fauxToolCall(name, {}), { stopReason: "toolUse" }),
    assistant(scenario === "guardrail" ? "BLOCK" : "Done", { stopReason: "stop" }),
  ]);
  const agent = defineAgent({
    model: faux.getChatModel(), name: "main", instructions: "test", tools: [tool],
    maxStepsPerTurn: scenario.includes("limit") ? 1 : 5,
    guardrails: { output: [{ name: "g", execute: ({ output }) => ({ tripwireTriggered: output.includes("BLOCK") }) }] },
  });
  try {
    if (scenario === "ordinary" || scenario === "live") await session.goal.create({ objective: "test", budget: { turns: 1 } });
    async function execute(): Promise<RunResult> {
      const first = await runner.run(agent, "go", { session, signal: controller.signal });
      if (live) return first;
      assert.equal(first.status, "interrupted");
      assert.equal(first.executionUsage?.steps, 1);
      assert.equal(first.executionUsage?.toolCalls, 0);
      if (scenario === "changed") version++;
      if (scenario === "changed-mcp") Object.assign(tool.schema, { executionVersion: "2" });
      const interruption = structuredClone(getInterruptionState(first)!);
      // Only the stored checkpoint is authoritative, even at the same revision.
      const frame = interruption.frames[interruption.rootFrameId]!;
      Object.assign(frame.execution, { progress: { steps: 0, recoveries: 0, usage: emptyUsage() } });
      const resumed = await runner.resume(agent, {
        interruption, answers: { [first.interruptions[0]!.approvalId]: { kind: "approval", decision: "approved" } },
      }, { session });
      if (scenario !== "changed-after-input") return resumed;
      assert.equal(resumed.status, "interrupted");
      const question = resumed.interruptions[0]!;
      assert.ok(!("reviewed" in question));
      assert.notEqual(question.approvalId, first.interruptions[0]!.approvalId);
      version++;
      return runner.resume(agent, {
        interruption: getInterruptionState(resumed)!,
        answers: { [question.approvalId]: { kind: "input", data: true } },
      }, { session });
    }
    if (scenario.includes("limit")) {
      await assert.rejects(execute(), /max steps exceeded: 1/);
      assert.equal(log.filter((e) => e.type === "turn.step.started").length, 1);
    } else if (scenario === "guardrail") {
      const failure = await execute().catch((error) => error);
      assert.match(failure.message, /tripwire/);
      assert.equal(log.filter((e) => e.type === "guardrail.blocked").length, 1);
      const previous = log.find((e) => e.type === "turn.step.completed")!;
      assert.equal(session.usage?.totalTokens, previous.usage.totalTokens + failure.usage.totalTokens);
    } else if (scenario === "cancel-approval") {
      assert.equal((await execute()).status, "aborted");
      assert.equal(log.filter((e) => e.type === "turn.ended" && e.reason === "cancelled").length, 1);
    } else {
      const result = await execute();
      assert.equal(result.status, "completed");
      const steps = log.filter((e) => e.type === "turn.step.started");
      assert.deepEqual(steps.map((e) => e.step), [1, 2]);
      assert.equal(steps[0]!.turnId, steps[1]!.turnId);
      assert.equal(result.executionUsage?.modelCalls, 2);
      assert.equal(result.executionUsage?.toolCalls, scenario === "changed" || scenario === "changed-mcp" ? 0 : 1);
      assert.equal(result.executionUsage?.turns, 1);
      const tokens = log.reduce((sum, event) => sum + (event.type === "turn.step.completed" ? event.usage.totalTokens : 0), 0);
      assert.ok(tokens > 0);
      assert.equal(result.usage.totalTokens, tokens);
      assert.equal(session.usage?.totalTokens, tokens);
      if (!scenario.startsWith("changed")) {
        assert.equal(session.goal.snapshot()?.tokensUsed, tokens);
        assert.equal(session.goal.snapshot()?.turnsUsed, 1);
      }
    }
    assert.deepEqual(runs, scenario === "changed" || scenario === "changed-mcp" || scenario === "cancel-approval" ? [] : [1]);
    assert.equal(await store.getState(INTERRUPTION_STATE_KEY), null);
    console.log("PASS", scenario);
  } finally {
    await session.close();
    faux.unregister();
  }
}

// Two conflicting calls serialize. Aborting the first must not launch the queued side effect.
for (const abortAt of ["run", "review"]) {
  const faux = registerFauxProvider();
  const controller = new AbortController();
  let started = 0;
  const tool = defineTool({
    name: "serial", description: "serial", parameters: z.object({}),
    resolve: () => ({ approvalRule: "serial", run: async () => {
      started++;
      controller.abort();
      return { content: [] };
    } }),
  });
  const runner = testRunner({ permission: { mode: "yolo" }, capabilities: [{
    name: "review",
    hooks: { reviewToolCall: async ({ phase }) => {
      if (phase === "allowed" && abortAt === "review") controller.abort();
    } },
  }] });
  faux.setResponses([assistant([fauxToolCall("serial", {}), fauxToolCall("serial", {})], { stopReason: "toolUse" })]);
  const agent = defineAgent({ name: "main", model: faux.getChatModel(), instructions: "test", tools: [tool] });
  const result = await runner.run(agent, "go", { signal: controller.signal });
  assert.equal(result.status, "aborted");
  assert.equal(started, abortAt === "run" ? 1 : 0);
  assert.equal(result.executionUsage?.toolCalls, started);
  assert.equal(result.messages.filter((m) => m.role === "toolResult").length, 2);
  faux.unregister();
  console.log("PASS abort during", abortAt);
}
