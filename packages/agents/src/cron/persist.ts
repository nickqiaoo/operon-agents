import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { acquireLocalFileLock } from "operon-agents-core/internal";
import type { CronTask } from "./types.ts";

export const CRON_ID_REGEX = /^[0-9a-f]{8}$/;

export function isValidCronTask(obj: unknown): obj is CronTask {
  if (typeof obj !== "object" || obj === null) return false;
  const o = obj as Record<string, unknown>;
  if (typeof o["id"] !== "string" || !CRON_ID_REGEX.test(o["id"])) return false;
  if (typeof o["cron"] !== "string") return false;
  if (typeof o["prompt"] !== "string") return false;
  if (typeof o["createdAt"] !== "number") return false;
  if (o["recurring"] !== undefined && typeof o["recurring"] !== "boolean") return false;
  if (o["lastFiredAt"] !== undefined && (typeof o["lastFiredAt"] !== "number" || !Number.isFinite(o["lastFiredAt"]))) return false;
  if (o.pending !== undefined) {
    const pending = o.pending as Partial<NonNullable<CronTask["pending"]>>;
    if (!pending || typeof pending.id !== "string" || !pending.id.startsWith("cron_") ||
        !Number.isFinite(pending.through) || typeof pending.stale !== "boolean") return false;
  }
  return true;
}

/** One serialized snapshot per harness. */
export interface CronPersistence {
  /** One owner from the initial read through the final flush. */
  acquire?(): Promise<() => Promise<void>>;
  load(): Promise<CronTask[]>;
  save(tasks: readonly CronTask[]): Promise<void>;
}

/** The local preset owns this file. The scheduler never needs to scan or open session stores. */
export function localCronPersistence(path: string): CronPersistence {
  return {
    acquire: () => acquireLocalFileLock(path),
    async load() {
      let raw: string;
      try { raw = await readFile(path, "utf8"); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
      const tasks: unknown = JSON.parse(raw);
      if (!Array.isArray(tasks) || !tasks.every(t => isValidCronTask(t) && typeof t.sessionId === "string" && t.sessionId.length > 0)) {
        throw new Error(`Invalid cron registry: ${path}`);
      }
      return tasks;
    },
    async save(tasks) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temp = path + "." + randomUUID() + ".tmp";
      try {
        await writeFile(temp, JSON.stringify(tasks), { mode: 0o600, flag: "wx" });
        await rename(temp, path);
      } catch (error) {
        await unlink(temp).catch(() => undefined);
        throw error;
      }
    },
  };
}
