import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DiskSessionRepository } from "../store/index.ts";
import { acquireLocalFileLock, ownsLocalFileLock } from "../store/local-file-lock.ts";

async function withDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "file-lock-"));
  try { await fn(dir); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

async function plant(path: string, token: string) {
  await mkdir(path + ".lock", { recursive: true });
  await writeFile(path + ".lock/" + token, "");
}

const UUID = "00000000-0000-4000-8000-000000000000";
const identifiable = process.platform !== "win32";

test("a live owner excludes a second writer, in this process or another", () => withDir(async dir => {
  const path = join(dir, "a");
  const release = await acquireLocalFileLock(path);
  assert.equal(await ownsLocalFileLock(path, release.token), true);
  await assert.rejects(acquireLocalFileLock(path), /Another writer owns/);
  await release();
  assert.equal(await ownsLocalFileLock(path, release.token), false);

  const module = new URL("../store/local-file-lock.ts", import.meta.url).href;
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e",
    `import { acquireLocalFileLock } from ${JSON.stringify(module)};
     await acquireLocalFileLock(${JSON.stringify(path)}); console.log("held"); setInterval(() => {}, 1000);`], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise(resolve => child.stdout.once("data", resolve));
    await assert.rejects(acquireLocalFileLock(path, 100), /Another writer owns/);
  } finally {
    const exited = new Promise(resolve => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
  }
  await (await acquireLocalFileLock(path))();
  assert.deepEqual(await readdir(dir), []);
}));

test("a lock left by a crash is reclaimed even when its pid is in use again", { skip: !identifiable }, () => withDir(async dir => {
  // This process got the crashed owner's pid (a restarted container), or some other process did.
  for (const pid of [process.pid, process.ppid]) {
    const path = join(dir, "p" + pid);
    await plant(path, `${pid}-abcdef012345-${UUID}`);
    const started = performance.now();
    await (await acquireLocalFileLock(path))();
    assert(performance.now() - started < 5_000);
  }
  const home = join(dir, "home");
  await plant(join(home, "sessions", "session_catalog.jsonl"), `${process.pid}-abcdef012345-${UUID}`);
  const started = performance.now();
  await new DiskSessionRepository(home).create({ id: "s", workDir: dir });
  assert(performance.now() - started < 5_000);
}));

test("an owner that cannot be identified is assumed alive", () => withDir(async dir => {
  const path = join(dir, "a");
  await plant(path, `${process.pid}-0-${UUID}`);
  await assert.rejects(acquireLocalFileLock(path), /Another writer owns/);
}));
