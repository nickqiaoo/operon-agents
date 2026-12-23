// Deterministic hand-off races. The gates control storage and the producer separately.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdir, mkdtemp, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BackgroundManager } from "../capabilities/background/manager.ts";
import { CodeBackgroundTask } from "../capabilities/background/code-task.ts";
import { StoreBackgroundTaskPersistence } from "../capabilities/background/persist.ts";
import type { AgentRecord } from "../store/store.ts";
import { taskOutputRef } from "../tool/background-task.ts";
import { conversationOutput, recordOutput } from "../capabilities/background/output-source.ts";
import { codeOutputRecord } from "../tool/execution/code-output.ts";
import { MemoryStore } from "../store/log-store.ts";
import { DiskSessionStore } from "../store/disk-store.ts";
import { DiskBackgroundTaskPersistence } from "../capabilities/background/persist-disk.ts";
import { isValidPersistedTask } from "../capabilities/background/persist.ts";
import { backgroundOutputTool } from "../capabilities/background/tools.ts";
import { fauxAssistantMessage } from "./faux.ts";
import { ToolExecution } from "../tool/execution/tool-execution.ts";
import { ExecutionOutput, OutputBudget } from "../tool/execution/tool-output.ts";
import { bashTool } from "../tool/builtin/bash.ts";
import { LocalEnvironment } from "../tool/environment-local.ts";
import type { ToolTaskOptions, ToolUpdate } from "../tool/types.ts";

async function fixture(t: TestContext, maxRunningTasks = 1) {
  const root = await mkdtemp(join(tmpdir(), "operon-tool-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "work");
  await mkdir(cwd);
  class Target extends LocalEnvironment {
    readonly fileSystemId: string;
    constructor(id: string) { super(cwd); this.fileSystemId = id; }
    override gethome() { return root; }
  }
  const environment = new Target("original");
  const background = new BackgroundManager({ maxRunningTasks });
  const store = new MemoryStore();
  background.attach({ environment, store });
  const read = async (address: string) => {
    const source = recordOutput(store, address, true);
    let cursor: string | undefined;
    let text = "";
    for (;;) {
      const page = await source.read(cursor, 65536);
      text += page.content;
      if (!page.hasMore) return text;
      assert.notEqual(page.nextCursor, cursor);
      cursor = page.nextCursor;
    }
  };
  const parent = new AbortController();
  const offers: string[] = [];
  const events: ToolUpdate[] = [];
  const newCall = (host: BackgroundManager | null = background, nested = false) => new ToolExecution({
    parent: parent.signal, id: "call", environment, background: host ?? undefined, nested,
    advertise: id => { offers.push(id); },
    update: event => { events.push(event); },
  });
  const call = newCall();
  const done = Promise.withResolvers<void>();
  let starts = 0;
  function task(options?: Partial<ToolTaskOptions<string>>): ToolTaskOptions<string> {
    return {
      output: { kind: "records", final: value => ({ type: "result", text: value }) },
      run: async () => { starts++; await done.promise; return "answer"; },
      adapter: ({ wait, stop, outputAddress }) => {
        assert.ok(outputAddress);
        return new CodeBackgroundTask(async () => {
          await wait();
          return { ok: true };
        }, "test", { environment, outputAddress, abort: stop, toolCallId: "call" });
      },
      ...options,
    };
  }
  const start = (options?: Partial<ToolTaskOptions<string>>, execution = call) =>
    execution.runTask(task(options)).finally(() => execution.close());
  const detach = (id = offers[0]!) => background.requestDetach("call", id);
  return { root, store, read, Target, parent, background, environment, offers, events, call, newCall, task, start, detach, done, starts: () => starts };
}

function gateAppend(store: MemoryStore) {
  const started = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  const append = store.appendRecord.bind(store);
  store.appendRecord = async record => {
    if (codeOutputRecord(record)) {
      started.resolve(record.address!);
      await release.promise;
    }
    return append(record);
  };
  return { started: started.promise, release: () => release.resolve() };
}

test("an unresponsive foreground tool loses its offer and writer at the abort deadline", async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = f.call.run("unresponsive", () => f.start());
  const rejected = assert.rejects(result, /aborted by grace timeout \(2000ms\)/);
  assert.equal(f.offers.length, 1);
  f.parent.abort();
  assert.ok(f.call.signal.aborted);
  t.mock.timers.tick(2_000);
  await rejected;
  assert.equal(getEventListeners(f.call.signal, "abort").length, 0);
  assert.deepEqual(await f.detach(), { moved: false, reason: "unavailable" });
  assert.equal(f.call.output.tryWrite("late"), false);
  f.done.resolve();
});

test("cancellation before invocation never starts the tool", async t => {
  const f = await fixture(t);
  f.parent.abort();
  await assert.rejects(f.call.run("cancelled", () => f.start()), /cancelled/);
  assert.equal(f.starts(), 0);
  assert.equal(f.call.output.tryWrite("late"), false);
});

test("live-only, remote-only and nested calls never create local log files or offers", async t => {
  const f = await fixture(t);
  for (const call of [f.newCall(null), f.newCall(new BackgroundManager({ remoteOnly: true })), f.newCall(f.background, true)]) {
    const reply = f.start({}, call);
    await call.output.write("x".repeat(90_000));
    f.done.resolve();
    assert.equal((await reply).kind, "completed");
    assert.notEqual(call.signal, f.parent.signal);
  }
  const starts = f.starts();
  await assert.rejects(f.start({ background: true }, f.newCall(null)), /unavailable/);
  assert.equal(f.starts(), starts);
  assert.deepEqual(f.offers, []);
  assert.equal(f.events.length, 3);
  assert.deepEqual(await readdir(f.root), ["work"]);
  f.call.close();
  assert.equal(getEventListeners(f.parent.signal, "abort").length, 0);
});

test("foreground records spill by UTF-8 bytes without a task or a file", async t => {
  const f = await fixture(t);
  const reply = f.start({ output: { kind: "records", thresholdBytes: 4 } });
  await f.call.output.write("😀");
  assert.deepEqual(await readdir(f.root), ["work"]);
  await f.call.output.write("a");
  const file = await f.call.output.prepare();
  assert.match(file, /^code-run:/);
  assert.equal(await f.read(file), "😀a");
  assert.equal(f.background.list(false).length, 0);
  f.done.resolve();
  assert.deepEqual(await reply, { kind: "completed", value: "answer", outputAddress: f.call.output.address });
  await f.call.output.close();
  assert.deepEqual(await readdir(f.root), ["work"]);
});

test("small writes stay in memory until promotion, then share a timer and a byte threshold", async t => {
  const f = await fixture(t);
  const batches: number[] = [];
  const append = f.store.appendRecord.bind(f.store);
  f.store.appendRecord = async (record: AgentRecord) => {
    batches.push(Buffer.byteLength(codeOutputRecord(record)!.text));
    return append(record);
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const log = new ExecutionOutput(() => {});
  log.enableRecords(f.store, new OutputBudget());
  for (let i = 0; i < 1000; i++) assert.ok(log.tryWrite("行\n"));
  t.mock.timers.tick(1000);
  assert.deepEqual(await readdir(f.root), ["work"]);
  const path = await log.prepare();
  assert.deepEqual(batches, [4000]);
  for (let i = 0; i < 1000; i++) assert.ok(log.tryWrite("x"));
  t.mock.timers.tick(249);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(batches, [4000]);
  t.mock.timers.tick(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(batches, [4000, 1000]);
  await log.write("y".repeat(65_536));
  assert.deepEqual(batches, [4000, 1000, 65_536]);
  assert.ok(log.tryWrite("end"));
  await log.close();
  assert.deepEqual(batches, [4000, 1000, 65_536, 3]);
  assert.equal(await f.read(path), "行\n".repeat(1000) + "x".repeat(1000) + "y".repeat(65_536) + "end");
});

test("detach waits for its prefix, coalesces requests, and drains later batches before settlement", async t => {
  const f = await fixture(t);
  const first = gateAppend(f.store);
  const reply = f.start();
  f.call.output.progress({ kind: "status", text: "progress" });
  f.call.output.tryWrite("first😀\n");
  const one = f.detach(), two = f.detach();
  const file = await first.started;
  assert.equal(f.background.hasCapacity(), false);
  assert.equal(f.background.list(false).length, 0);
  assert.equal(f.call.attached, true);
  const last = gateAppend(f.store);
  const next = "b".repeat(65_536);
  f.call.output.tryWrite(next);
  first.release();
  await last.started;
  const moved = await one;
  assert.ok(moved.moved);
  assert.deepEqual(await two, moved);
  assert.deepEqual(await reply, { kind: "detached", taskId: moved.taskId, reason: "requested" });
  assert.equal(f.starts(), 1);
  assert.equal(getEventListeners(f.parent.signal, "abort").length, 0);
  assert.equal(await f.read(file), "first😀\n");
  f.parent.abort();
  assert.equal(f.call.signal.aborted, false);
  f.call.output.tryWrite("last\n", "stderr");
  f.done.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.background.getTask(moved.taskId)?.status, "running");
  last.release();
  assert.equal((await f.background.wait(moved.taskId))?.status, "completed");
  assert.equal(await f.read(file), "first😀\n" + next + "last\n--- result ---\nanswer\n");
  assert.deepEqual(f.events.map(e => e.kind), ["status", "stdout", "stdout", "custom"]);
  assert.equal(f.events.at(-1)?.customKind, "detached");
  assert.equal(f.call.output.tryWrite("late"), false);
});

for (const cause of ["completed", "aborted", "pausing"] as const) {
  test(cause + " while saving wins over a late write, without leaking a slot", async t => {
    const f = await fixture(t);
    const gate = gateAppend(f.store);
    let pausing = false;
    const reply = f.start({ canDetach: () => !pausing });
    f.call.output.tryWrite("hello");
    const request = f.detach();
    const file = await gate.started;
    if (cause === "completed") f.done.resolve();
    if (cause === "aborted") f.parent.abort();
    if (cause === "pausing") { pausing = true; gate.release(); }
    assert.deepEqual(await request, { moved: false, reason: "unavailable" });
    assert.equal(f.background.hasCapacity(), true);
    assert.equal(f.call.signal.aborted, cause === "aborted");
    f.done.resolve();
    assert.equal((await reply).kind, "completed");
    gate.release();
    await f.call.output.close();
    assert.deepEqual(f.background.list(false), []);
    assert.deepEqual(await readdir(f.root), ["work"]);
  });
}

test("capacity failure allows a retry, explicit background cannot launch without admission", async t => {
  const f = await fixture(t);
  const slot = f.background.reserveTask()!;
  await assert.rejects(f.start({ background: true }, f.newCall()), /Too many/);
  assert.equal(f.starts(), 0);
  const reply = f.start();
  f.call.output.tryWrite("preface");
  assert.deepEqual(await f.detach(), { moved: false, reason: "capacity" });
  assert.deepEqual(await readdir(f.root), ["work"]);
  slot.release();
  const result = await f.detach();
  assert.ok(result.moved);
  assert.equal((await reply).kind, "detached");
  f.done.resolve();
  assert.equal((await f.background.wait(result.taskId))?.status, "completed");
  assert.equal(f.starts(), 1);
});

test("execution ids distinguish even calls with identical tool ids", async t => {
  const f = await fixture(t);
  const other = f.newCall();
  const first = f.start(), second = f.start({}, other);
  assert.equal(new Set(f.offers).size, 2);
  assert.deepEqual(await f.background.requestDetach("call", "unknown"), { moved: false, reason: "unavailable" });
  const result = await f.detach(f.offers[1]);
  assert.ok(result.moved);
  assert.equal((await second).kind, "detached");
  assert.deepEqual(await f.detach(f.offers[1]), { moved: false, reason: "unavailable" });
  assert.ok(f.call.attached);
  f.done.resolve();
  assert.equal((await first).kind, "completed");
  await f.background.wait(result.taskId);
});

test("an append error blocks transfer and never retries an uncertain prefix", async t => {
  const f = await fixture(t);
  let attempts = 0;
  f.store.appendRecord = async () => { attempts++; throw new Error("disk full"); };
  const reply = f.start();
  f.call.output.tryWrite("first");
  assert.deepEqual(await f.detach(), { moved: false, reason: "output" });
  assert.deepEqual(await f.detach(), { moved: false, reason: "output" });
  assert.equal(attempts, 1);
  assert.equal(f.call.output.tryWrite("live"), false);
  assert.equal(f.events.at(-1)?.text, "live");
  assert.ok(f.call.attached);
  f.done.resolve();
  assert.deepEqual(await reply, { kind: "completed", value: "answer", outputIncomplete: true });
  await f.call.output.close();
});

test("a delayed foreground spill cannot publish an unconfirmed output address", async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const gate = gateAppend(f.store);
  const reply = f.start({ output: { kind: "records", thresholdBytes: 0 } });
  f.call.output.tryWrite("data");
  const path = await gate.started;
  f.done.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(250);
  assert.deepEqual(await reply, { kind: "completed", value: "answer", outputIncomplete: true });
  gate.release();
  await f.call.output.close();
  assert.equal(await f.read(path), "data");
});

test("a foreground reference already contains the final result when returned", async t => {
  const f = await fixture(t);
  const reply = f.start();
  f.call.output.tryWrite("x".repeat(65537));
  f.done.resolve();
  const response = await reply;
  assert.ok(response.kind === "completed" && response.outputAddress);
  assert.equal(await f.read(response.outputAddress), "x".repeat(65537) + "--- result ---\nanswer\n");
});

test("switching stores during admission cannot register output in another session", async t => {
  const f = await fixture(t);
  const gate = gateAppend(f.store);
  const reply = f.start();
  f.call.output.tryWrite("original");
  const transfer = f.detach();
  const path = await gate.started;
  f.background.attach({ store: new MemoryStore(), environment: f.environment });
  gate.release();
  assert.deepEqual(await transfer, { moved: false, reason: "output" });
  assert.deepEqual(f.background.list(false), []);
  assert.equal(f.call.output.tryWrite("later"), true);
  assert.ok(f.call.attached);
  f.done.resolve();
  assert.equal((await reply).kind, "completed");
  await f.call.output.close();
  assert.equal(await f.read(path), "originallater--- result ---\nanswer\n");
});

test("background append failure preserves the real result and persists an incomplete log warning", async t => {
  const f = await fixture(t);
  const persistence = new StoreBackgroundTaskPersistence(new MemoryStore());
  f.background.attach({ environment: f.environment, store: f.store, persistence });
  const result = await f.start({ background: true });
  assert.equal(result.kind, "detached");
  f.store.appendRecord = async () => { throw new Error("disk full"); };
  f.done.resolve();
  const task = await f.background.wait(result.taskId);
  assert.equal(task?.status, "completed");
  assert.equal(task?.outputIncomplete, true);
  await f.background.flush();
  assert.equal((await persistence.readTask(result.taskId))?.outputIncomplete, true);
});

test("resolving a saved file requires its original environment, even at an identical path", async t => {
  const f = await fixture(t);
  const persistence = new StoreBackgroundTaskPersistence(new MemoryStore());
  f.background.attach({ environment: f.environment, store: f.store, persistence });
  const logPath = join(f.root, "test.log");
  await writeFile(logPath, "a😀字answer\n");
  const taskId = f.background.spawnCommand(async () => {
    await f.done.promise;
    return { stdout: "", stderr: "", exitCode: 0, timedOut: false, terminated: false, truncated: false };
  }, "test", "test", { environment: f.environment, logPath });
  assert.ok(f.background.hasLiveProcessOn(f.environment));
  f.done.resolve();
  await f.background.wait(taskId);
  await f.background.flush();
  assert.equal(f.background.hasLiveProcessOn(f.environment), false);
  Object.assign(f.environment, { fileSystemId: "replaced" });
  await assert.rejects(f.background.readOutput(taskId), /original task output environment/);
  const restored = new BackgroundManager();
  restored.attach({ environment: new f.Target("other"), persistence });
  await assert.rejects(restored.readOutput(taskId), /original task output environment/);
  await assert.rejects(restored.readOutputDelta(taskId, undefined), /original task output environment/);
  restored.setEnvironments([new f.Target("original")]);
  assert.equal((await restored.readOutput(taskId)).content, "a😀字answer\n");
  const first = await restored.readOutputDelta(taskId, undefined, 6);
  assert.equal(first.content, "a😀");
  assert.equal(first.nextCursor, "f:5");
  assert.equal((await restored.readOutputDelta(taskId, first.nextCursor)).content, "字answer\n");
});

test("restoring and stopping require the original filesystem even with a matching sandbox and pid", async t => {
  const f = await fixture(t);
  const path = join(f.root, "shared.log");
  await writeFile(path + ".exit", "0");
  const outputRef = taskOutputRef({ kind: "file", environment: f.environment, path });
  assert.ok(outputRef?.kind === "file" && outputRef.environmentId);
  const wrong = new f.Target("other");
  assert.equal(wrong.sandbox.id, f.environment.sandbox.id);
  let probes = 0;
  Object.assign(wrong.commands, {
    async list() { probes++; return [{ pid: 42, cmd: "job", args: [path] }]; },
    async kill() { probes++; return true; },
  });
  for (const mode of ["wrong", "ambiguous", "missing", "unique"] as const) {
    const persistence = new StoreBackgroundTaskPersistence(new MemoryStore());
    const taskId = "bash-" + mode;
    await persistence.writeTask({
      schemaVersion: 2, revision: 1, taskId, kind: "process", command: "job", description: taskId,
      status: "running", startedAt: Date.now(), endedAt: null, exitCode: null,
      outputRef: mode === "missing" ? { kind: "file", path } : outputRef,
      process: { pid: 42, sandboxId: f.environment.sandbox.id },
    });
    const manager = new BackgroundManager();
    const environments = mode === "ambiguous" ? [f.environment, new f.Target("original")]
      : mode === "wrong" ? [] : [f.environment];
    manager.attach({ environment: wrong, persistence, environments });
    await manager.loadFromDisk();
    if (mode !== "unique") assert.equal(await manager.stop(taskId), undefined);
    await manager.reconcile();
    assert.equal(manager.getTask(taskId)?.status, mode === "unique" ? "completed" : "lost");
  }
  assert.equal(probes, 0);
});

test("a shared budget bounds pending record bytes and releases credit on close", async t => {
  const f = await fixture(t);
  const budget = new OutputBudget(8);
  const log = new ExecutionOutput(() => {});
  log.enableRecords(f.store, budget, 1);
  await log.write("123");
  const path = await log.prepare();
  assert.equal(log.tryWrite("45678123"), true);
  assert.equal(log.tryWrite("9"), false);
  assert.equal(log.status.incomplete, true);
  assert.equal(budget.reserve(1), false);
  await log.close();
  assert.equal(await f.read(path), "12345678123");
  assert.ok(budget.reserve(8));
});

test("an async producer can exceed the pending-byte cap and preserve split Unicode characters", async t => {
  const f = await fixture(t);
  const budget = new OutputBudget();
  const log = new ExecutionOutput(() => {});
  log.enableRecords(f.store, budget);
  const text = "x".repeat(16_383) + "😀漢".repeat(160_000);
  await log.write(text);
  const path = await log.prepare();
  await log.close();
  assert.equal(await f.read(path), text);
  assert.ok(budget.reserve(8 * 1024 * 1024));
});

test("a timed-out preparation does not commit late and retry joins the same writer", async t => {
  const f = await fixture(t);
  const first = gateAppend(f.store);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reply = f.start();
  f.call.output.tryWrite("queued\n");
  assert.equal(f.background.hasCapacity(), true);
  const prepare = f.detach();
  const path = await first.started;
  t.mock.timers.tick(15_000);
  assert.deepEqual(await prepare, { moved: false, reason: "output" });
  assert.equal(f.background.hasCapacity(), true);
  assert.ok(f.call.attached);
  first.release();
  assert.equal(await f.call.output.prepare(), path);
  assert.equal(f.background.list(false).length, 0);
  const result = await f.detach();
  assert.ok(result.moved);
  assert.equal((await reply).kind, "detached");
  f.done.resolve();
  await f.background.wait(result.taskId);
  assert.equal(await f.read(path), "queued\n--- result ---\nanswer\n");
  assert.equal(f.starts(), 1);
});

test("a hung final append cannot block terminal notification forever", async t => {
  const f = await fixture(t);
  const result = await f.start({ background: true });
  const last = gateAppend(f.store);
  assert.equal(result.kind, "detached");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.done.resolve();
  await last.started;
  t.mock.timers.tick(30_000);
  const task = await f.background.wait(result.taskId);
  assert.equal(task?.status, "completed");
  assert.equal(task.outputIncomplete, true);
  last.release();
});

test("a transferred call outlives its turn and stops emitting to its previous observer", async t => {
  const f = await fixture(t);
  const response = f.start();
  const moved = await f.detach();
  assert.ok(moved.moved);
  assert.equal((await f.detach()).moved, false);
  f.parent.abort();
  assert.equal(f.call.signal.aborted, false);
  f.call.output.tryWrite("no longer live");
  assert.deepEqual(await response, { kind: "detached", taskId: moved.taskId, reason: "requested" });
  assert.deepEqual(f.events, [{ kind: "custom", customKind: "detached", customData: { taskId: moved.taskId } }]);
  f.done.resolve();
  await f.background.wait(moved.taskId);
  assert.equal(f.starts(), 1);
});

test("a deadline that can only detach keeps waiting when the call cannot move", async t => {
  const f = await fixture(t);
  let asked = 0;
  const response = f.start({ deadline: { ms: 5, then: "detach" }, canDetach: () => { asked++; return "input"; } });
  while (!asked) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(await f.detach(), { moved: false, reason: "input" });
  assert.ok(f.call.attached);
  f.done.resolve();
  assert.deepEqual(await response, { kind: "completed", value: "answer" });
});

test("a small foreground program never allocates a session shard", async t => {
  const f = await fixture(t);
  const response = f.start();
  f.call.output.tryWrite("tiny\n");
  f.done.resolve();
  assert.deepEqual(await response, { kind: "completed", value: "answer" });
  assert.deepEqual(await f.store.listAddresses(), []);
  assert.deepEqual(f.background.list(false), []);
});

test("a detached program resumes from the same cursor on disk with no environment", async t => {
  const f = await fixture(t);
  const session = join(f.root, "session");
  const store = new DiskSessionStore(session);
  const persistence = new DiskBackgroundTaskPersistence(session);
  f.background.attach({ store, persistence, environment: f.environment });
  const response = f.start();
  f.call.output.tryWrite("头😀\n");
  const moved = await f.detach();
  assert.ok(moved.moved);
  const id = moved.taskId;
  assert.deepEqual(await response, { kind: "detached", taskId: id, reason: "requested" });
  assert.ok(f.background.hasLiveProcessOn(f.environment));
  const prefix = await f.background.readOutput(id);
  assert.equal(prefix.content, "头😀\n");
  assert.match(prefix.nextCursor!, /^r:/);
  const source = await f.background.outputSource(id);
  const idle = await source.read(prefix.nextCursor);
  assert.equal(idle.content, "");
  assert.equal(idle.nextCursor, prefix.nextCursor);
  const tail = Array.from({ length: 12 }, (_, i) => {
    f.call.output.toolCompleted({ name: "Read", ok: true, ms: i });
    f.call.output.tryWrite("第" + i + "条🙌\n", "stderr");
    return "[tools.Read -> ok (" + i + " ms)]\n第" + i + "条🙌\n";
  }).join("") + "--- result ---\nanswer\n";
  f.done.resolve();
  assert.equal((await f.background.wait(id))?.status, "completed");
  await f.background.flush();
  assert.equal(f.background.hasLiveProcessOn(f.environment), false);
  const record = await persistence.readTask(id);
  assert.ok(record?.outputRef?.kind === "code-run");
  assert.equal(isValidPersistedTask({ ...record, outputRef: { kind: "file", path: "legacy.log" } }), false);
  assert.equal(isValidPersistedTask({ ...record, outputRef: { kind: "code-run", address: "main" } }), false);

  const restored = new BackgroundManager();
  const reopenedStore = new DiskSessionStore(session);
  restored.attach({ store: reopenedStore, persistence: new DiskBackgroundTaskPersistence(session) });
  await restored.loadFromDisk();
  const records: AgentRecord[] = [];
  for await (const row of reopenedStore.readRecords({ address: record.outputRef.address })) records.push(row);
  const events = records.flatMap(r => r.type === "custom" && r.name === "code_output" ? [r.data] : []);
  assert.equal(events.length, 26);
  assert.deepEqual(events[1], { type: "tool.completed", name: "Read", ok: true, ms: 0, endBytes: Buffer.byteLength("头😀\n[tools.Read -> ok (0 ms)]\n") });
  const reopened = await restored.outputSource(id);
  let cursor = prefix.nextCursor;
  let collected = "";
  do {
    const page = await reopened.read(cursor, 17);
    assert.ok(Buffer.byteLength(page.content) <= 17);
    assert.notEqual(page.nextCursor, cursor);
    collected += page.content;
    cursor = page.nextCursor;
    if (!page.hasMore) break;
  } while (collected.length < tail.length);
  assert.equal(collected, tail);
  const preview = await reopened.snapshot(12);
  assert.equal(preview.truncated, true);
  assert.equal(preview.sizeBytes, Buffer.byteLength(prefix.content + tail));
  assert.equal(preview.nextCursor, cursor);
  assert.ok(tail.endsWith(preview.content));
  await assert.rejects(reopened.read("f:0"), /cursor/);
  await assert.rejects(reopened.read(undefined, 2), /UTF-8/);
  const pages: string[] = [];
  const done = Promise.withResolvers<void>();
  const follower = reopened.follow!(prefix.nextCursor, page => { pages.push(page.content); done.resolve(); });
  await done.promise;
  await follower.stop();
  assert.equal(pages.join(""), tail);

  const ctx = {
    address: "main", environment: f.environment, turnId: "t", toolCallId: "read", signal: f.parent.signal,
    output: f.call.output, runTask: f.call.runTask, suspend: (): never => { throw new Error("Unexpected suspension"); },
  };
  const plan = await backgroundOutputTool(restored).resolve({ task_id: id, max_bytes: 8 }, ctx);
  const allowed = await plan.run(ctx);
  assert.equal(allowed.isError, false);
  assert.ok(JSON.stringify(allowed.details).includes("next_cursor"));
  const denied = await plan.run({ ...ctx, address: "main/other" });
  assert.equal(denied.isError, true);
  assert.ok(!JSON.stringify(denied).includes("头"));
});

test("Bash preserves successful exit and names the original log when the preview fails", async t => {
  const f = await fixture(t);
  const { environment, background, call } = f;
  environment.withCwd = () => environment;
  const read = environment.files.read.bind(environment.files);
  environment.files.read = async (path, options) => {
    if (options?.range?.bounded) throw new Error("preview offline");
    return read(path, options);
  };
  const ctx = {
    environment, background, turnId: "turn", toolCallId: "bash", signal: call.signal,
    output: call.output, runTask: call.runTask, suspend: (): never => { throw new Error("Unexpected suspension"); },
  };
  const plan = await bashTool.resolve({ command: "printf 'once'" }, ctx);
  const result = await call.run("Bash", () => plan.run(ctx));
  assert.equal(result.isError, false);
  const text = result.content.map(part => part.type === "text" ? part.text : "").join("");
  assert.match(text, /Command executed successfully/);
  assert.match(text, /Output preview unavailable/);
  const logPath = /written to (.+\.log) —/.exec(text)?.[1];
  assert.ok(logPath);
  assert.equal((await read(logPath)).toString(), "once");
});

test("an answer pages by UTF-8 bytes, ignoring bookkeeping and replacing only on a new answer", async () => {
  const store = new MemoryStore();
  const address = "main/child";
  const source = conversationOutput(store, address);
  const say = (text: string) => store.appendRecord({ address, type: "context.append_message", message: fauxAssistantMessage(text) });
  const note = () => store.appendRecord({ address, type: "custom", name: "metadata", data: "private" });
  const original = "开🎯始abcdefghij尾";
  await say(original);
  const first = await source.read(undefined, 6);
  assert.equal(first.content, "开");
  assert.equal(first.replace, true);
  assert.equal(first.hasMore, true);
  await note();
  let page = first;
  let text = first.content;
  while (page.hasMore) {
    const cursor = page.nextCursor;
    page = await source.read(cursor, 6);
    assert.notEqual(page.nextCursor, cursor);
    assert.equal(page.replace, false);
    assert.ok(Buffer.byteLength(page.content) <= 6);
    text += page.content;
  }
  assert.equal(text, original);
  for (let i = 0; i < 20; i++) await note();
  const same = await source.read(page.nextCursor);
  assert.equal(same.replace, false);
  assert.equal(same.content, "");
  const readPage = store.readRecordPage.bind(store);
  let reads = 0;
  store.readRecordPage = async query => { reads++; return readPage(query); };
  assert.equal((await source.read(same.nextCursor)).content, "");
  assert.equal(reads, 1);
  const snapshot = await source.snapshot(6);
  assert.equal(snapshot.truncated, true);
  assert.ok(original.endsWith(snapshot.content));
  assert.equal((await source.read(snapshot.nextCursor)).content, "");
  await say("换🎯字");
  const newer = await source.read(first.nextCursor, 4);
  assert.equal(newer.replace, true);
  assert.equal(newer.content, "换");
  assert.equal(newer.hasMore, true);
  assert.equal((await source.read(newer.nextCursor)).content, "🎯字");
  await assert.rejects(source.read("r:0:0"), /cursor/);
  await assert.rejects(source.read(undefined, 3), /UTF-8/);
});
