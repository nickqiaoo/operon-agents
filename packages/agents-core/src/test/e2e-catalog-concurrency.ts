import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { promisify } from "node:util";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  DiskSessionRepository, DiskSessionStore, MemorySessionRepository, SessionRepositoryConflictError,
} from "../store/index.ts";
import { sessionCatalogPath } from "../store/session-catalog.ts";

async function withHome(fn: (home: string) => Promise<void>) {
  const home = await fs.mkdtemp(join(tmpdir(), "catalog-race-"));
  try { await fn(home); }
  finally { await fs.rm(home, { recursive: true, force: true }); }
}

async function oneWinner(...calls: Promise<unknown>[]) {
  const results = await Promise.allSettled(calls);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  for (const r of results) if (r.status === "rejected") assert(r.reason instanceof SessionRepositoryConflictError);
}

test("memory commits a concurrent session id only once", async () => {
  const repo = new MemorySessionRepository();
  await oneWinner(...["a", "b"].map(workDir => repo.create({ id: "same", workDir })));
});

test("create and fork reserve one id across projects and repositories", () => withHome(async home => {
  const a = new DiskSessionRepository(home);
  const b = new DiskSessionRepository(home);
  await a.create({ id: "source", workDir: home });
  await b.list();
  const id = "x".repeat(220);
  await oneWinner(a.create({ id, workDir: "a" }), b.create({ id, workDir: "b" }));
  await oneWinner(a.create({ id: "fork", workDir: "a" }), b.fork("source", { id: "fork" }));
  await a.delete(id);
  await assert.rejects(b.create({ id, workDir: "c" }), SessionRepositoryConflictError);
  await a.delete(id, { purge: true });
  await b.create({ id, workDir: "c" });
  assert.equal((await a.list()).length, 3);
}));

test("opened repositories follow appends, replacement snapshots, direct writes and tombstones", () => withHome(async home => {
  const a = new DiskSessionRepository(home);
  const b = new DiskSessionRepository(home);
  await b.list();
  const handle = await a.create({ id: "s", workDir: home });
  assert(await b.open("s"));
  await a.rename("s", "测试");
  assert.equal((await b.get("s"))?.title, "测试");
  const file = sessionCatalogPath(join(home, "sessions"));
  await fs.appendFile(file, (JSON.stringify({ op: "patch", sessionId: "s", title: "snapshot" }) + "\n").repeat(260));
  await new DiskSessionRepository(home).list();
  assert.equal((await b.get("s"))?.title, "snapshot");
  const dir = handle.store.storageDir?.();
  assert(dir);
  await new DiskSessionStore(dir).putState("interrupt", {});
  assert.equal((await b.get("s"))?.durableState, "interrupted");
  await a.delete("s");
  assert.equal(await b.open("s"), undefined);
  assert.equal((await b.list()).length, 0);
  assert((await b.get("s"))?.deletedAt);
  await a.restore("s");
  assert(await b.open("s"));
  await a.delete("s", { purge: true });
  assert.equal(await b.get("s"), undefined);
}));

function writer(home: string, code: string) {
  const module = JSON.stringify(new URL("../store/repository.ts", import.meta.url).href);
  const script = `import { DiskSessionRepository, SessionRepositoryConflictError } from ${module};
    const repo = new DiskSessionRepository(process.argv[1]);
    ${code}`;
  return promisify(execFile)(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, home],
    { timeout: 15_000, env: { HOME: home } });
}

test("separate processes share one id and serialize state changes without losing keys", () => withHome(async home => {
  const repo = new DiskSessionRepository(home);
  const handle = await repo.create({ id: "shared", workDir: home });
  const workers = await Promise.all(Array.from({ length: 4 }, (_, i) => writer(home, `
    const { store } = await repo.open("shared");
    try {
      await repo.create({ id: "contended", workDir: "project-${i}" });
      console.log("created");
    } catch (error) {
      if (!(error instanceof SessionRepositoryConflictError)) throw error;
    }
    for (let n = 0; n < 10; n++) await store.putState("ext:${i}", n);
    await repo.rename("shared", "writer-${i}");
  `)));
  assert.equal(workers.filter(w => w.stdout.trim() === "created").length, 1);
  for (let i = 0; i < workers.length; i++) assert.equal(await handle.store.getState("ext:" + i), 9);
  assert.equal((await repo.list()).length, 2);
  assert.equal((await repo.get("shared"))?.title, (await handle.store.getState("meta") as {title: string}).title);
}));

test("a process exit between state and index releases both locks for recovery", () => withHome(async home => {
  const repo = new DiskSessionRepository(home);
  await repo.create({ id: "s", workDir: home });
  await writer(home, `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const append = fs.appendFile;
    fs.appendFile = async (path, ...args) => {
      if (String(path).endsWith("session_catalog.jsonl")) process.exit(0);
      return append(path, ...args);
    };
    syncBuiltinESMExports();
    await repo.delete("s");
    throw new Error("did not reach the crash point");
  `);
  assert.equal(await repo.open("s"), undefined);
  await repo.restore("s");
  assert(await new DiskSessionRepository(home).open("s"));
}));

test("an open during a write cannot consume its repair marker before state.json commits", () => withHome(async home => {
  const a = new DiskSessionRepository(home);
  const handle = await a.create({ id: "s", workDir: home });
  const dir = handle.store.storageDir?.();
  assert(dir);
  const state = join(dir, "state.json");
  const catalog = sessionCatalogPath(join(home, "sessions"));
  const { rename, appendFile } = fs;
  let fail = false;
  try {
    fs.rename = async (from, to) => {
      if (to === state) {
        await new DiskSessionRepository(home).list();
        fail = true;
      }
      return rename(from, to);
    };
    fs.appendFile = async (path, ...args) => {
      if (fail && path === catalog) throw new Error("simulated index failure");
      return appendFile(path, ...args);
    };
    syncBuiltinESMExports();
    await assert.rejects(a.delete("s"), /simulated index failure/);
  } finally {
    fs.rename = rename;
    fs.appendFile = appendFile;
    syncBuiltinESMExports();
  }
  assert(JSON.parse(await fs.readFile(state, "utf8")).meta.deletedAt);
  assert.equal(await new DiskSessionRepository(home).open("s"), undefined);
  assert.equal(await a.open("s"), undefined);
}));

test("a process that only writes keeps the catalog bounded", () => withHome(async home => {
  const repo = new DiskSessionRepository(home);
  const { store } = await repo.create({ id: "s", workDir: home });
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  for (let i = 0; i < 600; i++) await store.putState("session:usage", { ...usage, totalTokens: i });
  await repo.create({ id: "t", workDir: home });
  const lines = (await fs.readFile(sessionCatalogPath(join(home, "sessions")), "utf8")).trim().split("\n");
  assert(lines.length < 400, String(lines.length));
  assert.equal((await new DiskSessionRepository(home).get("s"))?.usage?.totalTokens, 599);
}));
