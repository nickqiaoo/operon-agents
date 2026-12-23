import assert from "node:assert/strict";
import { appendFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DiskSessionStore } from "../store/disk-store.ts";
import { pageRecords } from "../store/log-store.ts";
import type { StoredAgentRecord } from "../store/store.ts";

const dir = await mkdtemp(join(tmpdir(), "operon-page-"));
try {
  const store = new DiskSessionStore(dir);
  const key = "extension:snapshot:data";
  await store.putState(key, { count: 1 });
  const release = store.beginStateSnapshot();
  const value = await store.getState(key) as { count: number };
  value.count = 3;
  assert.deepEqual(await store.getState(key), { count: 1 });
  await store.putState(key, { count: 2 });
  assert.deepEqual(await store.getState(key), { count: 2 });
  await store.deleteState(key);
  assert.equal(await store.getState(key), null);
  release();
  await new DiskSessionStore(dir).putState(key, { count: 4 });
  assert.deepEqual(await store.getState(key), { count: 4 });
  const rows: StoredAgentRecord[] = Array.from({ length: 3400 }, (_, i) => ({
    sequence: String(9007199254740993n + BigInt(i) * 2n),
    record: { type: "custom", address: i % 7 === 0 ? "side" : "main", name: "sample",
      data: { i, text: "🪁测试".repeat(i === 1840 ? 13000 : i % 14) } },
  }));
  for (const address of ["main", "side"]) {
    const folder = join(dir, "agents", address);
    await mkdir(folder, { recursive: true });
    const lines = rows.filter(r => r.record.address === address).map(r => JSON.stringify(r));
    await writeFile(join(folder, "log.jsonl"), lines.join("\r\n") + '\r\n{"sequence":"');
  }
  for (const address of ["main", undefined]) {
    const selected = rows.filter(r => address === undefined || r.record.address === address);
    for (const order of ["desc", "asc"] as const) {
      for (const index of [undefined, 0, 140, 1839, 1840, 2237, 3399]) {
        const after = index === undefined ? undefined : rows[index]!.sequence;
        const options = { address, order, after, limit: 87 };
        assert.deepEqual(await store.readRecordPage(options), pageRecords(selected, options));
      }
    }
  }
  // A read may ignore an unfinished write. The next append must also leave a readable file.
  for (const complete of [false, true]) {
    const root = join(dir, complete ? "missing-lf" : "torn");
    const first = new DiskSessionStore(root);
    const main = join(root, "agents", "main", "log.jsonl");
    const row = { type: "custom" as const, name: "large", data: "🪁".repeat(34000) };
    await first.appendRecord(row);
    await first.close();
    const last = JSON.stringify({ sequence: "3", record: row });
    await appendFile(main, complete ? last : Buffer.from(last).subarray(0, -5));
    const reopened = new DiskSessionStore(root);
    const page = { address: "main", limit: 10 };
    assert.equal((await reopened.readRecordPage(page)).data.length, complete ? 3 : 2);
    const next = complete ? "4" : "3";
    assert.equal(await reopened.appendRecord({ type: "context.replace", messages: [] }), next);
    await reopened.close();
    const verify = new DiskSessionStore(root);
    const records = await verify.readRecordPage(page);
    assert.deepEqual(records.data.map(r => r.sequence), complete ? ["1", "2", "3", "4"] : ["1", "2", "3"]);
    const index = await verify.getState("checkpoint-offset:main") as { offset: number };
    assert.equal(JSON.parse((await readFile(main)).subarray(index.offset).toString()).sequence, next);
    await appendFile(main, '{"sequence":"bad","record":{}}');
    const invalid = await readFile(main);
    await assert.rejects(new DiskSessionStore(root).appendRecord(row), /invalid stored record envelope/);
    assert.deepEqual(await readFile(main), invalid);
    await appendFile(main, "\n");
    await appendFile(main, "{bad}\n");
    await assert.rejects(new DiskSessionStore(root).readRecordPage(page), /corrupted line/);
  }
} finally { await rm(dir, { recursive: true, force: true }); }
console.log("PASS disk windows, both directions, sparse global cursors, torn tail and multi-block UTF-8");
