#!/usr/bin/env node
/**
 * Run a package's `e2e*.ts` scripts, each in its own process, and report every failure at the
 * end instead of stopping at the first one.
 *
 *   node ../../scripts/run-tests.mjs <dir> [name filter]
 *
 * `TEST_JOBS=8` runs that many at once. The default is one, since several suites measure time.
 */
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const [dir = "test", filter = ""] = process.argv.slice(2);
const jobs = Number(process.env.TEST_JOBS ?? 1);
if (!Number.isSafeInteger(jobs) || jobs < 1) throw new Error("TEST_JOBS must be a positive integer");
const files = readdirSync(dir).filter((name) => /^e2e.*\.ts$/.test(name) && name.includes(filter)).sort();
if (files.length === 0) throw new Error(`no e2e*.ts matching "${filter}" in ${dir}`);

const run = (file) => new Promise((resolve) => {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(dir, file)], { stdio: ["ignore", "pipe", "pipe"] });
  const output = [];
  child.stdout.on("data", (chunk) => output.push(chunk));
  child.stderr.on("data", (chunk) => output.push(chunk));
  child.on("error", (error) => output.push(Buffer.from(String(error))));
  child.on("close", (code) => {
    process.stdout.write(`\n▶ ${join(dir, file)}\n`);
    process.stdout.write(Buffer.concat(output));
    resolve(code === 0);
  });
});

const failed = [];
const queue = files[Symbol.iterator]();
await Promise.all(Array.from({ length: jobs }, async () => {
  for (const file of queue) if (!(await run(file))) failed.push(file);
}));
console.log(`\n${files.length - failed.length}/${files.length} files passed`);
if (failed.length > 0) {
  console.error(`FAILED:\n${failed.sort().map((file) => `  ${join(dir, file)}`).join("\n")}`);
  process.exitCode = 1;
}
