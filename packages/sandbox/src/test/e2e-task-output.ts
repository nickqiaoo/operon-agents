// Start real shell processes behind both vendor protocols. The fake transports
// expose no whole-file read API and count every command used to follow a log.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BackgroundManager, LocalEnvironment, type CommandHandle, type ByteRange, type FilesystemEvent, type WatchHandle } from "operon-agents-core";
import { CloudflareEnvironment } from "../cloudflare/environment.ts";
import type { CloudflareSandboxClient } from "../cloudflare/cf-api.ts";
import { E2BEnvironment } from "../e2b/environment.ts";
import type { E2BSandbox, E2BRunOpts } from "../e2b/e2b-api.ts";

async function fixture(t: TestContext, backend: "cloudflare" | "e2b") {
  const cwd = await mkdtemp(join(tmpdir(), "operon-output-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const host = new LocalEnvironment(cwd);
  const windows: string[] = [];
  const writers: string[] = [];
  const remote = new Map<string, CommandHandle>();
  let rejected = false;
  let whole = 0;
  function inspect(cmd: string): string {
    if (cmd.includes("tail -c")) {
      windows.push(cmd);
      if (rejected) return "exit 127";
    } else if (cmd.includes("trap ")) writers.push(cmd);
    return cmd;
  }
  const rejectWhole = async () => { whole++; throw new Error("unexpected full read"); };
  const e2b = {
    sandboxId: "test",
    commands: {
      run: async (cmd: string, opts: E2BRunOpts) => {
        if (cmd.includes("trap ")) {
          assert.equal(opts.onStdout, undefined);
          assert.equal(opts.onStderr, undefined);
          assert.equal(opts.retainOutput, false);
        }
        return host.commands.start(inspect(cmd), opts);
      },
    },
    files: {
      write: (path: string, data: string) => writeFile(path, data),
      remove: (path: string) => rm(path, { force: true }),
      read: rejectWhole,
    },
  } as unknown as E2BSandbox;
  const cf = {
    commands: { execute: (cmd: string) => host.commands.run(inspect(cmd)) },
    files: {
      writeFile: (path: string, data: string) => writeFile(path, Buffer.from(data, "base64")),
      readFile: rejectWhole,
      mkdir: async () => {},
    },
    processes: {
      startProcess: async (cmd: string) => {
        const handle = await host.commands.start(inspect(cmd));
        const processId = String(handle.pid);
        remote.set(processId, handle);
        return { processId, pid: handle.pid };
      },
      streamProcessLogs: async (id: string) => new ReadableStream<Uint8Array>({
        async start(controller) {
          const { exitCode, stdout, stderr } = await remote.get(id)!.wait();
          assert.equal(stdout, "");
          assert.equal(stderr, "");
          controller.enqueue(Buffer.from("data: " + JSON.stringify({ type: "exit", exitCode }) + "\n\n"));
          controller.close();
        },
      }),
    },
  } as unknown as CloudflareSandboxClient;
  const env = backend === "cloudflare"
    ? new CloudflareEnvironment(() => cf, { cwd, fileSystemId: "test" })
    : new E2BEnvironment(() => e2b, { cwd });
  return { cwd, env, windows, writers, reject: () => { rejected = true; }, whole: () => whole };
}

for (const backend of ["cloudflare", "e2b"] as const) {
  test(backend + " reads only bounded windows, flushes the final bytes and preserves exit status", async t => {
    const f = await fixture(t, backend);
    const path = join(f.cwd, "log's name");
    let output = "";
    const h = await f.env.commands.start("printf '%65535s' ''; printf '😸中文'; printf error >&2; exit 7", {
      outputFile: path, retainOutput: false, onStdout: data => { output += data; },
    });
    const result = await h.wait();
    assert.equal(result.exitCode, 7);
    assert.equal(result.stdout, "");
    assert.equal(await readFile(path + ".exit", "utf8"), "7");
    assert.equal(output, " ".repeat(65535) + "😸中文error");
    assert.equal(f.writers.length, 1);
    assert.doesNotMatch(f.writers[0]!, /\btee\b|pipefail/);
    assert.ok(f.windows.some(line => line.includes("tail -c +65537")));
    assert.ok(f.windows.every(line => line.includes("head -c 65536")));
    assert.equal(f.whole(), 0);
  });

  test(backend + " a background writer needs no subscriber and serves a cursor on demand", async t => {
    const f = await fixture(t, backend);
    const path = join(f.cwd, "task.log");
    const manager = new BackgroundManager();
    const id = manager.spawnCommand(async () => {
      const h = await f.env.commands.start("printf 'a😊好'; printf '%131072s' ''", { outputFile: path, retainOutput: false });
      return { ...await h.wait(), timedOut: false, terminated: false, truncated: false };
    }, "test", "test", { environment: f.env, logPath: path });
    assert.equal((await manager.wait(id))?.status, "completed");
    assert.equal(f.windows.length, 0);
    const source = await manager.outputSource(id);
    const page = await source.read(undefined, 6);
    assert.equal(page.content, "a😊");
    assert.equal((await source.read(page.nextCursor, 4)).content, "好 ");
    assert.ok(f.windows[1]?.includes("tail -c +6"));
    f.reject();
    await assert.rejects(source.read(page.nextCursor, 4), /bounded output/);
    assert.equal(f.whole(), 0);
  });

  test(backend + " a failed final read cannot turn a successful command into a failure", async t => {
    const f = await fixture(t, backend);
    f.reject();
    const path = join(f.cwd, "write.log");
    const handle = await f.env.commands.start("printf kept", { outputFile: path });
    const result = await handle.wait();
    assert.equal(result.exitCode, 0);
    assert.equal(result.outputIncomplete, true);
    assert.equal(await readFile(path, "utf8"), "kept");
    assert.equal(f.whole(), 0);
    assert.equal(f.writers.length, 1);
  });

  test(backend + " stopping a subscriber leaves the process writing to its original file", async t => {
    const f = await fixture(t, backend);
    const path = join(f.cwd, "task.log");
    let received!: () => void;
    const ready = new Promise<void>(resolve => { received = resolve; });
    let output = "";
    const h = await f.env.commands.start("printf first; for i in 1 2 3 4 5 6; do [ -f done ] && break; sleep 0.5; done; printf last", {
      outputFile: path, retainOutput: false,
      onStdout: data => { output += data; received(); },
    });
    await Promise.race([ready, h.wait()]);
    assert.equal(output, "first");
    await h.stopOutput!();
    const count = f.windows.length;
    await writeFile(join(f.cwd, "done"), "");
    assert.equal((await h.wait()).exitCode, 0);
    assert.equal(f.windows.length, count);
    assert.equal(output, "first");
    assert.equal(await readFile(path, "utf8"), "firstlast");
  });
}

/** Drive watch notifications separately from the bytes written by the command. */
function watchedCommand(late: boolean) {
  let done!: () => void;
  const exited = new Promise<void>(resolve => { done = resolve; });
  let ready!: () => void;
  const subscribed = new Promise<void>(resolve => { ready = resolve; });
  let notify!: (event: FilesystemEvent) => void;
  let stops = 0;
  const sdk = {
    sandboxId: "watched",
    commands: {
      run: async () => ({ pid: 77, wait: async () => { await exited; return { exitCode: 0 }; } }),
    },
    files: {
      write: async () => {},
      watchDir: async (path: string, cb: typeof notify, opts: { user: string; timeoutMs: number }): Promise<WatchHandle> => {
        assert.equal(path, "/tmp/logs");
        assert.equal(opts.user, "worker");
        assert.equal(opts.timeoutMs, 0);
        notify = cb;
        if (late) await subscribed;
        return { stop: async () => { stops++; } };
      },
    },
  } as unknown as E2BSandbox;
  const env = new E2BEnvironment(sdk, { cwd: "/work", runAs: "worker" });
  const offsets: number[] = [];
  const data = Buffer.from("😀最后");
  let written = 2;
  Object.assign(env.files, {
    read: async (_path: string, { range }: { range: ByteRange }) => {
      assert.equal(range.bounded, true);
      assert.equal(range.length, 65536);
      offsets.push(range.offset!);
      return data.subarray(range.offset, written);
    },
  });
  return {
    start: () => env.commands.start("job", { outputFile: "/tmp/logs/output" }),
    change(name: string) { notify({ name, type: "write" }); },
    write(bytes: number) { written = bytes; },
    done, ready, offsets, stops: () => stops,
  };
}

test("e2b notifications wake a single byte reader and its final drain", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = watchedCommand(false);
  const handle = await f.start();
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  await advance(1);
  assert.equal(handle.stdout, "");
  f.change("another-task");
  await advance(100);
  assert.deepEqual(f.offsets, [0]);
  f.write(7);
  f.change("output");
  f.change("/tmp/logs/output");
  await advance(26);
  assert.deepEqual(f.offsets, [0, 2]);
  assert.equal(handle.stdout, "😀最");
  f.write(10);
  f.done();
  assert.equal((await handle.wait()).stdout, "😀最后");
  assert.deepEqual(f.offsets, [0, 2, 7]);
  assert.equal(f.stops(), 1);
  f.change("output");
  await advance(6000);
  assert.deepEqual(f.offsets, [0, 2, 7]);
});

test("e2b detaching before the watch RPC returns releases the late subscription exactly once", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = watchedCommand(true);
  const handle = await f.start();
  await handle.stopOutput!();
  f.ready();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.stops(), 1);
  f.change("output");
  f.done();
  assert.equal((await handle.wait()).exitCode, 0);
  t.mock.timers.tick(6000);
  assert.deepEqual(f.offsets, []);
  assert.equal(f.stops(), 1);
});
