import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { BackgroundManager, LocalEnvironment, MemoryStore, StoreBackgroundTaskPersistence, defineTool } from "operon-agents-core";
import { runCalls } from "operon-agents-core/internal";
import { registerFauxProvider } from "../../agents/test/faux.ts";
import { createRunCodeTool } from "../src/run-code-tool.ts";
import { createQuickJSRuntime } from "../src/runtime-quickjs.ts";

// Hold a real nested dispatch across the transfer. The original step's signal
// must stop before reaching the detached program, even inside an existing call.
for (const mode of ["full", "stop", "turnAbort", "fail", "stopWhileSaving"] as const) {
  test("QuickJS nested call: " + mode, { timeout: 10_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "detach-code-"));
    class Target extends LocalEnvironment { override gethome() { return root; } }
    const environment = new Target(join(root, "work"));
    const store = new MemoryStore();
    const background = new BackgroundManager({ maxRunningTasks: 1 });
    const saving = Promise.withResolvers<string>();
    const persist = Promise.withResolvers<void>();
    const persistence = new StoreBackgroundTaskPersistence(store);
    const write = persistence.writeTask.bind(persistence);
    persistence.writeTask = async task => {
      saving.resolve(task.taskId);
      if (mode === "stopWhileSaving") await persist.promise;
      await write(task);
    };
    background.attach({ environment, store, persistence });
    const runtime = createQuickJSRuntime();
    const faux = registerFauxProvider();
    const parent = new AbortController();
    const entered = Promise.withResolvers<AbortSignal>();
    const finish = Promise.withResolvers<void>();
    const progress: string[] = [];
    let count = 0;
    const probe = defineTool({
      name: "Probe", description: "Wait for the test", parameters: z.object({}),
      async execute(_args, ctx) {
        count++;
        ctx.output.tryWrite("nested-start");
        entered.resolve(ctx.signal);
        await finish.promise;
        ctx.output.tryWrite("nested-end");
        return "complete";
      },
    });
    const program = createRunCodeTool({ description: "Test nested dispatch", runtime, limits: { maxWallMs: 5000 } });
    const label = program.schema.name;
    const slot = mode === "full" ? background.reserveTask() : undefined;
    let attempt: string | undefined;
    const result = runCalls({
      input: {
        turnId: "t", background, signal: parent.signal, environment, address: "main", model: faux.getChatModel(),
        dispatchEvent: event => {
          if (event.type === "tool.detachable") attempt = event.executionId;
          if (event.type === "tool.progress" && event.toolName === "Probe") {
            assert.equal(event.parentToolCallId, "call");
            progress.push(event.update.text!);
          }
        },
      },
      stepNumber: 1,
      tools: new Map([[label, program], ["Probe", probe]]),
    }, [{
      type: "toolCall", id: "call", name: label, arguments: {
        description: "probe",
        code: mode === "fail" ? "await tools.Probe({}); throw Error('expected failure')" : "return await tools.Probe({})",
      },
    }]);
    try {
      const nested = await Promise.race([entered.promise, result.then(batch => { throw new Error(JSON.stringify(batch)); })]);
      assert.ok(attempt);
      assert.notEqual(nested, parent.signal);
      const moved = await background.requestDetach("call", attempt);
      if (mode === "full") {
        assert.deepEqual(moved, { moved: false, reason: "capacity" });
        assert.equal(nested.aborted, false);
        finish.resolve();
        assert.ok(!(await result).results[0]?.isError);
        assert.deepEqual(progress, ["nested-start", "nested-end"]);
        assert.deepEqual(background.list(false), []);
        return;
      }
      assert.ok(moved.moved);
      const reply = (await result).results[0]!;
      assert.ok(reply.details && typeof reply.details === "object" && "taskId" in reply.details);
      assert.equal(reply.details.taskId, moved.taskId);
      assert.equal(await saving.promise, moved.taskId);
      if (mode === "stopWhileSaving" || mode === "stop") {
        const stopping = background.stop(moved.taskId, "stop now");
        assert.ok(nested.aborted);
        persist.resolve();
        finish.resolve();
        assert.equal((await stopping)?.status, "killed");
      } else {
        parent.abort();
        assert.equal(nested.aborted, false);
        finish.resolve();
        const task = await background.wait(moved.taskId, 3000);
        assert.equal(task?.status, mode === "fail" ? "failed" : "completed");
        const log = await background.readOutput(moved.taskId);
        assert.match(log.content, mode === "fail" ? /expected failure/ : /complete/);
      }
      assert.equal(count, 1);
      assert.deepEqual(progress, ["nested-start"]);
    } finally {
      slot?.release();
      finish.resolve();
      persist.resolve();
      await result;
      await background.stopAll();
      await background.flush();
      background.detachRuntime();
      faux.unregister();
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
}
