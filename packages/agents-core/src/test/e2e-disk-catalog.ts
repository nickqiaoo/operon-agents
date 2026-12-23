import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiskSessionRepository, DiskSessionStore } from "../store/index.ts";
import { appendSessionCatalogRecord, readSessionCatalog, sessionCatalogPath } from "../store/session-catalog.ts";

const home = await fs.mkdtemp(join(tmpdir(), "catalog-recovery-"));
const read = fs.readFile;
let reads = 0;
let unavailable: string | undefined;
fs.readFile = (async (...args: Parameters<typeof read>) => {
  if (String(args[0]).endsWith("/state.json")) reads++;
  if (args[0] === unavailable) throw Object.assign(new Error("temporarily unreadable"), { code: "EIO" });
  return read(...args);
}) as typeof read;
syncBuiltinESMExports();
try {
  const repo = new DiskSessionRepository(home);
  const paths: string[] = [];
  for (let i = 0; i < 60; i++) {
    const handle = await repo.create({ id: "s" + i, ownerKey: "alice", workDir: home });
    paths.push(handle.store.storageDir!());
    await handle.store.putState("ext:example", "x".repeat(256 * 1024));
    await handle.store.flush?.();
  }
  await repo.delete("s0");
  await repo.rename("s1", "unchanged");
  await (await repo.open("s2"))!.store.putState("interrupt", { question: "continue?" });
  // A healthy index never reads unrelated state, including when a file is unavailable.
  reads = 0;
  unavailable = join(paths[0]!, "state.json");
  const cold = new DiskSessionRepository(home);
  assert.equal((await cold.get("s59"))?.ownerKey, "alice");
  assert.equal((await cold.list({ ownerKey: "alice" })).length, 59);
  assert.equal((await cold.list({ ownerKey: "bob" })).length, 0);
  assert.equal((await cold.get("s1"))?.title, "unchanged");
  assert.equal((await cold.get("s2"))?.durableState, "interrupted");
  assert.equal(await cold.open("s0"), undefined);
  assert.equal(reads, 0, "no state.json reads for a healthy catalog");
  await assert.rejects(cold.restore("s0"), /temporarily unreadable/);
  assert.equal(await cold.open("s0"), undefined);
  unavailable = undefined;
  // A direct write simulates a crash between the state commit and its catalog update.
  await new DiskSessionStore(paths[2]!).deleteState("interrupt");
  reads = 0;
  const repaired = new DiskSessionRepository(home);
  assert.equal((await repaired.get("s2"))?.durableState, "idle");
  assert.equal(reads, 1, "only the dirty session was read");
  const catalog = sessionCatalogPath(join(home, "sessions"));
  // History, not the number of sessions, grew. Compact without walking session files.
  const summaries = Array.from({ length: 1000 }, (_, i) => JSON.stringify({
    op: "patch", sessionId: "s4", title: "title " + i, usage: { totalTokens: i },
  })).join("\n") + "\n";
  await fs.appendFile(catalog, summaries);
  const before = await readSessionCatalog(join(home, "sessions"));
  reads = 0;
  assert.equal((await new DiskSessionRepository(home).list()).length, 59);
  assert.equal(reads, 0);
  assert.equal((await read(catalog, "utf8")).trim().split("\n").length, 61);
  assert.deepEqual(await readSessionCatalog(join(home, "sessions")), before);
  // Queue a second writer between folding the old file and installing the new one.
  await fs.appendFile(catalog, summaries);
  const rename = fs.rename;
  let concurrent: Promise<void> | undefined;
  try {
    fs.rename = async (from, to) => {
      if (to === catalog && !concurrent) {
        concurrent = appendSessionCatalogRecord(join(home, "sessions"), { op: "patch", sessionId: "s5", title: "during snapshot" });
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      await rename(from, to);
    };
    syncBuiltinESMExports();
    await new DiskSessionRepository(home).list();
    assert(concurrent);
    await concurrent;
  } finally { fs.rename = rename; syncBuiltinESMExports(); }
  assert.equal((await new DiskSessionRepository(home).get("s5"))?.title, "during snapshot");
  await fs.appendFile(catalog, '{"op":"torn');
  const original = await read(join(paths[0]!, "state.json"), "utf8");
  await fs.writeFile(join(paths[0]!, "state.json"), "{broken");
  const broken = new DiskSessionRepository(home);
  await assert.rejects(broken.list(), /state.json/);
  await assert.rejects(new DiskSessionStore(paths[0]!).putState("goal", {}), /state.json/);
  assert.equal(await read(join(paths[0]!, "state.json"), "utf8"), "{broken");
  await fs.writeFile(join(paths[0]!, "state.json"), original);
  assert.equal((await broken.list()).length, 59, "rebuild retries after repair");
  assert.equal(await broken.open("s0"), undefined);
  reads = 0;
  assert.equal((await new DiskSessionRepository(home).list()).length, 59);
  assert.equal(reads, 0);
  const live = await broken.open("s1");
  const release = live!.store.beginStateSnapshot!();
  await live!.store.getState("meta");
  await broken.rename("s1", "changed during open");
  await live!.store.putState("interrupt", {});
  release();
  assert.equal((await broken.get("s1"))?.title, "changed during open");
  const longId = "x".repeat(220);
  const same = await Promise.allSettled(["a", "b"].map(title => broken.create({ id: longId, title, workDir: home })));
  assert.equal(same.filter(r => r.status === "fulfilled").length, 1);
  const long = await broken.open(longId);
  assert(long);
  await fs.unlink(join(long.store.storageDir!(), "state.json"));
  await assert.rejects(long.store.putState("goal", {}), /ENOENT/);
  console.log("PASS cold catalog, bounded repair, ownership, tombstones and disk read errors");
} finally {
  fs.readFile = read;
  syncBuiltinESMExports();
  await fs.rm(home, { recursive: true, force: true });
}
