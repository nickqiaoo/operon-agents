/** The goal's clock counts work, not the calendar, and its reminder states the goal once. */
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { GoalStore, goalCapability, LocalEnvironment, defineAgent, defineTool, handoff, type Agent, type GoalBudgetInput, type Message } from "../index.ts";
import { GoalInjector } from "../capabilities/goal/injector.ts";
import { fauxAssistantMessage, fauxToolCall, openTestSession, registerFauxProvider, testRunner } from "./faux.ts";

let passed = 0;
async function check(label: string, run: () => void | Promise<void>): Promise<void> {
  await run();
  passed += 1;
  console.log(`✅ ${label}`);
}

await check("clock: runs of an active goal count, pauses and gaps between runs do not", async () => {
  const goal = new GoalStore();
  await goal.create({ objective: "o", budget: { wallClockMs: 150 } });
  await sleep(200); // idle: no run
  assert.equal(goal.snapshot()?.wallClockMs, 0);
  goal.runStarted();
  await sleep(60);
  await goal.pause();
  const atPause = goal.snapshot()!.wallClockMs;
  assert.ok(atPause >= 50 && atPause < 150, String(atPause));
  await sleep(200); // still running, but not for the goal
  await goal.resume();
  assert.equal(goal.accountTurn(), false, "paused time must not use up the budget");
  goal.runEnded();
  await sleep(200);
  goal.runStarted();
  assert.equal(goal.accountTurn(), false);
  await sleep(120);
  assert.equal(goal.accountTurn(), true);
  assert.equal(goal.snapshot()?.terminalReason, "time budget reached");
});

await check("clock: a reopened session continues from the time worked, not from the start date", async () => {
  const goal = new GoalStore();
  let stored: unknown;
  goal.attachPersistence(() => { stored = structuredClone(goal.durable()); });
  await goal.create({ objective: "o" });
  goal.runStarted();
  await sleep(40);
  goal.runEnded();
  const worked = goal.snapshot()!.wallClockMs;
  await sleep(120);
  const reopened = new GoalStore();
  reopened.restore(stored);
  assert.equal(reopened.snapshot()?.wallClockMs, worked);
});

await check("clock: a real run is timed, and the time stops with it", async () => {
  const faux = registerFauxProvider();
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("UpdateGoal", { objective: "o", status: "active" }), { stopReason: "toolUse" }),
    async () => { await sleep(50); return fauxAssistantMessage(fauxToolCall("UpdateGoal", { status: "paused" }), { stopReason: "toolUse" }); },
    fauxAssistantMessage("ok", { stopReason: "stop" }),
  ]);
  const goal = new GoalStore();
  const runner = testRunner({ environment: new LocalEnvironment(process.cwd()), capabilities: [goalCapability(goal)], permission: { mode: "yolo" } });
  await runner.run(defineAgent({ name: "worker", model: faux.getChatModel(), instructions: "x" }), "go");
  faux.unregister();
  const worked = goal.snapshot()!.wallClockMs;
  assert.ok(worked >= 45, String(worked));
  await sleep(30);
  assert.equal(goal.snapshot()?.wallClockMs, worked);
});

/** A goal with this budget, already set when `agent` is asked to work on it. */
async function runWithGoal(
  budget: GoalBudgetInput, replies: Parameters<ReturnType<typeof registerFauxProvider>["setResponses"]>[0],
  agentWith: (faux: ReturnType<typeof registerFauxProvider>) => Agent, signal?: AbortSignal,
) {
  const faux = registerFauxProvider();
  faux.setResponses(replies);
  const goal = new GoalStore();
  const session = await openTestSession({
    environment: new LocalEnvironment(process.cwd()), capabilities: [goalCapability(goal)], permission: { mode: "yolo" },
  });
  try {
    await goal.create({ objective: "o", budget });
    const result = await testRunner().run(agentWith(faux), "go", { session, signal }).catch((error: Error) => error);
    return { result, goal: goal.snapshot()!, spent: session.usage?.totalTokens, left: faux.getPendingResponseCount() };
  } finally {
    await session.close();
    faux.unregister();
  }
}
const toolStep = () => fauxAssistantMessage(fauxToolCall("GetGoal", {}), { stopReason: "toolUse" });
const worker = (faux: ReturnType<typeof registerFauxProvider>) => defineAgent({ name: "worker", model: faux.getChatModel(), instructions: "x" });

await check("budget: tokens and time stop a turn at the step that used them up", async () => {
  const tokens = await runWithGoal({ tokens: 1 }, Array.from({ length: 10 }, toolStep), worker);
  assert.equal(tokens.left, 9);
  assert.equal((tokens.result as { status?: string }).status, "completed");
  assert.equal(tokens.goal.status, "blocked");
  assert.equal(tokens.goal.terminalReason, "token budget reached");
  assert.equal(tokens.goal.tokensUsed, tokens.spent);
  assert.equal(tokens.goal.turnsUsed, 1);

  const slow = async () => { await sleep(60); return toolStep(); };
  const time = await runWithGoal({ wallClockMs: 50 }, Array.from({ length: 10 }, () => slow), worker);
  assert.equal(time.left, 9);
  assert.equal(time.goal.terminalReason, "time budget reached");
});

await check("budget: a turn budget never cuts a turn short", async () => {
  const run = await runWithGoal({ turns: 1 }, [toolStep(), toolStep(), fauxAssistantMessage("ok", { stopReason: "stop" })], worker);
  assert.equal(run.left, 0);
  assert.equal(run.goal.terminalReason, "turn budget reached");
});

await check("budget: what a cancelled, failed or handed-off turn spent counts, the turn does not", async () => {
  const controller = new AbortController();
  const cancelled = await runWithGoal({ tokens: 1_000_000 }, [
    toolStep(), toolStep(), () => { controller.abort(); return toolStep(); },
  ], worker, controller.signal);
  assert.equal((cancelled.result as { status?: string }).status, "aborted");

  const failed = await runWithGoal({ tokens: 1_000_000 }, [toolStep(), toolStep(), toolStep()],
    (faux) => defineAgent({ name: "worker", model: faux.getChatModel(), instructions: "x", maxStepsPerTurn: 2 }));
  assert.ok(failed.result instanceof Error);

  for (const { goal, spent } of [cancelled, failed]) {
    assert.ok(spent! > 0);
    assert.equal(goal.tokensUsed, spent);
    assert.equal(goal.turnsUsed, 0);
    assert.equal(goal.status, "active");
  }

  // The second agent ends the only turn that counts, with both agents' tokens on the goal.
  const handedOff = await runWithGoal({ turns: 1 }, [
    fauxAssistantMessage(fauxToolCall("transfer_to_second", {}), { stopReason: "toolUse" }),
    fauxAssistantMessage("ok", { stopReason: "stop" }),
  ], (faux) => {
    const second = defineAgent({ name: "second", model: faux.getChatModel(), instructions: "y" });
    return defineAgent({ name: "worker", model: faux.getChatModel(), instructions: "x", handoffs: [handoff(second)] });
  });
  assert.equal((handedOff.result as { finalAgent?: string }).finalAgent, "second");
  assert.equal(handedOff.goal.tokensUsed, handedOff.spent);
  assert.equal(handedOff.goal.turnsUsed, 1);
});

await check("budget: a cancelled turn that used the budget up blocks the goal", async () => {
  const controller = new AbortController();
  const stop = defineTool({
    name: "Stop", description: "d", parameters: z.object({}),
    resolve: () => ({ approvalRule: "Stop", run: async () => { controller.abort(); return { content: [] }; } }),
  });
  const run = await runWithGoal({ tokens: 1 }, [fauxAssistantMessage(fauxToolCall("Stop", {}), { stopReason: "toolUse" })],
    (faux) => defineAgent({ name: "worker", model: faux.getChatModel(), instructions: "x", tools: [stop] }), controller.signal);
  assert.equal((run.result as { status?: string }).status, "aborted");
  assert.equal(run.goal.status, "blocked");
  assert.equal(run.goal.terminalReason, "token budget reached");
});

await check("budget: a subagent's steps are neither counted nor stopped", async () => {
  const slow = async () => { await sleep(60); return toolStep(); };
  const run = await runWithGoal({ wallClockMs: 50 }, [
    fauxAssistantMessage(fauxToolCall("Agent", { description: "d", prompt: "p", subagent_type: "helper" }), { stopReason: "toolUse" }),
    slow, toolStep(), fauxAssistantMessage("CHILD DONE", { stopReason: "stop" }),
    toolStep(),
  ], (faux) => {
    const helper = defineAgent({ name: "helper", model: faux.getChatModel(), instructions: "h" });
    return defineAgent({ name: "worker", model: faux.getChatModel(), instructions: "x", subagents: [helper] });
  });
  assert.equal(run.left, 1, "the child runs to its end, then the root stops");
  assert.equal(run.goal.tokensUsed, run.spent);
});

await check("reminder: the goal is stated once, then again after a change or a compaction", async () => {
  const goal = new GoalStore();
  await goal.create({ objective: "ship the parser" });
  const injector = new GoalInjector(goal);
  const history: Message[] = [];
  const turn = () => {
    const result = injector.inject({ history, sessionId: "s", address: "main", originOf: () => undefined });
    history.push({ role: "user", content: result?.text ?? "nothing", timestamp: 0 });
    return result?.text;
  };
  assert.match(turn()!, /ship the parser/);
  const progress = turn()!;
  assert.doesNotMatch(progress, /ship the parser/);
  assert.match(progress, /Progress: 0 continuation turns/);
  assert.ok(progress.length < 450, String(progress.length));
  // The statement is folded away while a progress line survives: the line alone would refer to nothing.
  turn();
  injector.onContextCompacted(2, 0);
  assert.match(turn()!, /ship the parser/);
  goal.update({ objective: "ship the lexer" });
  assert.match(turn()!, /ship the lexer/);
  await goal.pause("lunch");
  assert.match(turn()!, /currently paused \(lunch\)/);
  assert.equal(turn(), undefined, "a resting goal has nothing new to say");
  await goal.resume();
  assert.match(turn()!, /ship the lexer/);
});
console.log(`\nALL PASS: ${passed}/${passed}`);
