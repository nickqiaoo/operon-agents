// Check the real built-in adapters: a full registry must not detach a child
// from its turn, lose its normal result or start an explicit background job.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { JsonObject } from "../protocol/index.ts";
import {
  BackgroundManager, backgroundCapability, defineAgent, ListenerSink,
  MemoryStore, NullEnvironment, type ToolResult,
} from "../index.ts";
import { fauxAssistantMessage, fauxToolCall, openTestSession, registerFauxProvider, testRunner } from "./faux.ts";

for (const name of ["Agent", "Workflow"] as const) {
  for (const mode of ["cancel", "complete", "retry", "explicitFull"] as const) {
    test(name + " with no capacity: " + mode, { timeout: 10_000 }, async () => {
      const background = new BackgroundManager({ maxRunningTasks: 1 });
      const events = new ListenerSink();
      let executionId: string | undefined;
      const result = Promise.withResolvers<ToolResult>();
      let childRuns = 0;
      events.subscribe(event => {
        if (event.type === "tool.detachable" && event.toolCallId === "call") executionId = event.executionId;
        if (event.type === "tool.result" && event.toolCallId === "call") result.resolve(event.result);
        if (event.type === "agent.started" && event.address !== "main") childRuns++;
      });
      const session = await openTestSession({
        store: new MemoryStore(), environment: new NullEnvironment(), events, permission: { mode: "yolo" },
        capabilities: [backgroundCapability(background)],
      });
      const faux = registerFauxProvider();
      const model = faux.getChatModel();
      const agent = defineAgent({ name: "main", model, subagents: [defineAgent({ name: "trial", model })] });
      const entered = Promise.withResolvers<AbortSignal>();
      const finish = Promise.withResolvers<void>();
      const parent = Promise.withResolvers<void>();
      const args: JsonObject = name === "Agent"
        ? { prompt: "test", description: "probe", subagent_type: "trial" }
        : { script: 'export const meta = { name:"probe",description:"probe" }; return await agent("one", {agentType:"trial"});' };
      const explicit = mode === "explicitFull";
      const controller = new AbortController();
      const slot = background.reserveTask()!;
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall(name, { ...args, run_in_background: explicit }, { id: "call" }), { stopReason: "toolUse" }),
        async (_ctx, opts) => {
          if (explicit) return fauxAssistantMessage("end", { stopReason: "stop" });
          entered.resolve(opts!.signal!);
          await finish.promise;
          return fauxAssistantMessage("child done", { stopReason: "stop" });
        },
        async () => { await parent.promise; return fauxAssistantMessage("done", { stopReason: "stop" }); },
      ]);
      const run = testRunner({}).run(agent, "exercise", { session, signal: controller.signal });
      try {
        if (explicit) {
          const reply = await result.promise;
          assert.equal(reply.isError, true);
          assert.match(JSON.stringify(reply.content), /Too many background tasks|capacity|already running/i);
          assert.equal(childRuns, 0);
          return;
        }
        const child = await entered.promise;
        const offeredId = executionId;
        assert.ok(offeredId);
        const detach = () => background.requestDetach("call", offeredId);
        assert.deepEqual(await detach(), { moved: false, reason: "capacity" });
        assert.equal(child.aborted, false);
        assert.deepEqual(background.list(false), []);
        if (mode === "cancel") {
          controller.abort();
          await setImmediate();
          assert.equal(child.aborted, true);
        } else if (mode === "complete") {
          finish.resolve();
          const reply = await result.promise;
          assert.ok(!reply.isError);
          assert.deepEqual(await detach(), { moved: false, reason: "unavailable" });
          assert.deepEqual(background.list(false), []);
        } else {
          slot.release();
          const moved = await detach();
          assert.ok(moved.moved);
          assert.deepEqual(await detach(), { moved: false, reason: "unavailable" });
          const reply = await result.promise;
          assert.equal((reply.details as { taskId: string }).taskId, moved.taskId);
          controller.abort();
          await setImmediate();
          assert.equal(child.aborted, false);
          finish.resolve();
          const task = await background.wait(moved.taskId, 3_000);
          assert.equal(task?.status, "completed");
          assert.equal(task.outputRef?.kind, name === "Agent" ? "conversation" : "workflow-run");
          assert.equal(childRuns, 1);
        }
      } finally {
        slot.release();
        finish.resolve();
        parent.resolve();
        await run;
        await session.close();
        faux.unregister();
      }
    });
  }
}
