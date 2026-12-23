import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

/** Stands in for a start time this platform cannot report. */
const UNKNOWN_START = "0";
const IDENTITY_TTL_MS = 1_000;
const run = promisify(execFile);

/**
 * When the process holding `pid` started, as an opaque id. A pid alone does not name a process:
 * it is reused after a crash, and a restarted container gets the very same one. Absent where the
 * platform (or a hidden /proc) does not say, which callers read as "assume it is the owner".
 */
async function readProcessStart(pid: number): Promise<string | undefined> {
  try {
    if (process.platform === "linux") {
      const [line, boot] = await Promise.all([
        readFile(`/proc/${pid}/stat`, "utf8"), readFile("/proc/sys/kernel/random/boot_id", "utf8"),
      ]);
      // The command name may contain spaces and parentheses; the fields start after the last one.
      const ticks = line.slice(line.lastIndexOf(")") + 2).split(" ")[19];
      return ticks && digest(boot.trim() + ticks);
    }
    if (process.platform === "win32") return undefined;
    // Fixed locale and zone: the same instant must always print the same way.
    const { stdout } = await run("ps", ["-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, timeout: 5_000 });
    return stdout.trim() ? digest(stdout.trim()) : undefined;
  } catch { return undefined; }
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

let ownStart: Promise<string | undefined> | undefined;
const seenStarts = new Map<number, { readonly at: number; readonly start: Promise<string | undefined> }>();

/** Contention polls every few milliseconds; look each neighbour up at most once a second. */
function processStart(pid: number): Promise<string | undefined> {
  if (pid === process.pid) return ownStart ??= readProcessStart(pid);
  const now = performance.now();
  const seen = seenStarts.get(pid);
  if (seen && now - seen.at < IDENTITY_TTL_MS) return seen.start;
  if (seenStarts.size >= 64) seenStarts.clear();
  const start = readProcessStart(pid);
  seenStarts.set(pid, { at: now, start });
  return start;
}

/** False only when the writer that published `token` is certainly gone. */
async function ownerAlive(token: string): Promise<boolean> {
  const [, pid, start] = /^([1-9]\d*)-([\da-f]+)-[\da-f-]+$/.exec(token) ?? [];
  if (!pid || !start) return true;
  try { process.kill(Number(pid), 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; }
  if (start === UNKNOWN_START) return true;
  const current = await processStart(Number(pid));
  return current === undefined || current === start;
}

/** Test the specific writer that published an intent. Never wait on it while holding the catalog lock. */
export async function ownsLocalFileLock(path: string, token: string): Promise<boolean> {
  try {
    await stat(path + ".lock/" + token);
    return await ownerAlive(token);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

// Publish a non-empty directory atomically. An obsolete owner can only remove
// its own unique token, even if two processes try to reclaim a crashed writer.
export async function acquireLocalFileLock(path: string, waitMs = 0) {
  const lock = path + ".lock";
  const token = [process.pid, await processStart(process.pid) ?? UNKNOWN_START, randomUUID()].join("-");
  const staging = lock + "." + token;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await mkdir(staging, { mode: 0o700 });
  const remove = async (dir: string, name: string) => {
    await unlink(dir + "/" + name).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    await rmdir(dir).catch(error => {
      if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY") throw error;
    });
  };
  try {
    await writeFile(staging + "/" + token, "", { flag: "wx", mode: 0o600 });
    const deadline = Date.now() + waitMs;
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(staging, lock);
        return Object.assign(() => remove(lock, token), { token });
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        const [name] = await readdir(lock).catch(error => {
          if (error.code !== "ENOENT") throw error;
          return [];
        });
        if (!name) {
          if (attempt && Date.now() >= deadline) throw error;
          continue;
        }
        if (!await ownerAlive(name)) {
          await remove(lock, name);
          continue;
        }
        if (Date.now() >= deadline) throw new Error("Another writer owns " + path);
        await delay(Math.min(25, 2 + attempt));
      }
    }
  } catch (error) {
    await remove(staging, token);
    throw error;
  }
}
