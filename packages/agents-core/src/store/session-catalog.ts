import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { DurableSessionState } from "./catalog-store.ts";
import type { Usage } from "../protocol/index.ts";
import { acquireLocalFileLock, ownsLocalFileLock } from "./local-file-lock.ts";
import type { BigIntStats } from "node:fs";

export interface DiskSessionCatalogEntry {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly workDir: string;
  /** {@link CreateSessionInput.ownerKey}; absent on rows written before it existed. */
  readonly ownerKey?: string;
  /** Set when the session was soft-deleted; its directory is retained. */
  readonly deletedAt?: number;
  readonly title?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly durableState: DurableSessionState;
  /** See `SessionSummary.usage`. */
  readonly usage?: Usage;
}

export type DiskSessionCatalogRecord =
  | { readonly op: "upsert"; readonly entry: DiskSessionCatalogEntry }
  | {
      readonly op: "patch";
      readonly sessionId: string;
      readonly title?: string | null;
      readonly updatedAt?: number;
      readonly durableState?: DurableSessionState;
      readonly usage?: Usage;
    }
  | { readonly op: "delete"; readonly sessionId: string };

export function sessionCatalogPath(sessionsDir: string): string {
  return join(sessionsDir, "session_catalog.jsonl");
}

export async function appendSessionCatalogRecord(
  sessionsDir: string,
  record: DiskSessionCatalogRecord,
): Promise<void> {
  await withCatalogWrite(sessionsDir, append => append(record));
}

/** A snapshot must cover both the read and the rename. A per-repository promise
 * alone cannot exclude another repository or process appending to the old file. */
export async function withCatalogWrite<T>(
  sessionsDir: string,
  operation: (append: (record: DiskSessionCatalogRecord) => Promise<void>) => Promise<T>,
): Promise<T> {
  const file = sessionCatalogPath(sessionsDir);
  const release = await acquireLocalFileLock(file, 30_000);
  try {
    return await operation(record => appendFile(file, JSON.stringify(record) + "\n", "utf8"));
  } finally { await release(); }
}

// A complete snapshot at the beginning distinguishes a healthy index from an old
// catalog that could have missed a state write. Later operations are append-only.
const VERSION = '{"op":"snapshot","version":2}';

export async function replaceSessionCatalog(
  sessionsDir: string, entries: Map<string, DiskSessionCatalogEntry>,
): Promise<CatalogSnapshot> {
  const target = sessionCatalogPath(sessionsDir);
  await mkdir(sessionsDir, { recursive: true, mode: 0o700 });
  const temp = target + "." + randomUUID();
  try {
    const lines = [...entries.values()].map(entry => JSON.stringify({ op: "upsert", entry }));
    await writeFile(temp, [VERSION, ...lines, ""].join("\n"), { flag: "wx", mode: 0o600 });
    await rename(temp, target);
    return { entries, file: await stat(target, { bigint: true }), records: entries.size, compact: false, rebuild: false };
  } finally { await unlink(temp).catch(() => {}); }
}

// One unique intent per summary-changing write. A direct DiskSessionStore writer
// in the repository layout leaves the intent for the next repository to fold.
// Ordinary standalone stores never write outside their own directory.
const INTENTS = ".catalog-pending";
const GROUP = /^wd_[a-z0-9-]+_[a-f0-9]{12}$/;

/** The repository key is the id alone, even across different project directories. */
export async function withSessionWrite<T>(dir: string, write: (marker?: string) => Promise<T>): Promise<T> {
  const root = dirname(dirname(dir));
  if (basename(root) !== "sessions" || !GROUP.test(basename(dirname(dir))) || !isSafeSessionId(basename(dir))) {
    return write();
  }
  const key = createHash("sha256").update(basename(dir)).digest("hex");
  const release = await acquireLocalFileLock(join(root, ".locks", key), 30_000);
  // A reader can recognize an active writer even before the marker has any content.
  try { return await write(key + "." + release.token); }
  finally { await release(); }
}

export async function beginCatalogUpdate(dir: string, marker?: string) {
  if (!marker) return;
  const group = basename(dirname(dir));
  const pending = join(dirname(dirname(dir)), INTENTS);
  await mkdir(pending, { recursive: true, mode: 0o700 });
  // The marker outlives the lock on failure or a direct store write.
  const path = join(pending, marker);
  await writeFile(path, group + "." + basename(dir), { flag: "wx", mode: 0o600 });
  return () => clearIntent(path);
}

async function clearIntent(path: string) {
  await unlink(path).catch(error => { if (error.code !== "ENOENT") throw error; });
}

export async function pendingCatalogUpdates(root: string) {
  const pending = join(root, INTENTS);
  const names = await readdir(pending).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const dirs = new Set<string>();
  const completed: string[] = [];
  for (const name of names) {
    const lock = /^([a-f0-9]{64})\.([1-9]\d*-[a-f0-9-]+)$/.exec(name);
    if (lock && await ownsLocalFileLock(join(root, ".locks", lock[1]!), lock[2]!)) continue;
    const contents = await readFile(join(pending, name), "utf8").catch(error => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const [group, id] = contents.split(".");
    // Legacy markers have a UUID filename and the same group.id body.
    if (!group || !GROUP.test(group) || !isSafeSessionId(id) || contents !== group + "." + id) continue;
    dirs.add(join(root, group, id));
    completed.push(name);
  }
  return { dirs, clear: async () => {
    for (const name of completed) await clearIntent(join(pending, name));
  } };
}

/** Fold the append-only catalog. Last operation wins. */
export async function readSessionCatalog(sessionsDir: string): Promise<Map<string, DiskSessionCatalogEntry>> {
  return (await loadSessionCatalog(sessionsDir)).entries;
}

export interface CatalogSnapshot {
  readonly entries: Map<string, DiskSessionCatalogEntry>;
  readonly records: number;
  readonly file?: BigIntStats;
  readonly rebuild: boolean;
  readonly compact: boolean;
}

/** An append extends one inode. Replacement or truncation needs a fresh fold.
 * The repository serializes folds so an incremental read can reuse the map. */
export async function loadSessionCatalog(sessionsDir: string, cached?: CatalogSnapshot): Promise<CatalogSnapshot> {
  const path = sessionCatalogPath(sessionsDir);
  const previous = cached?.rebuild ? undefined : cached?.file;
  try {
    if (previous && cached) {
      const current = await stat(path, { bigint: true });
      if (current.dev === previous.dev && current.ino === previous.ino &&
          current.size === previous.size && current.mtimeNs === previous.mtimeNs && current.ctimeNs === previous.ctimeNs) {
        return cached;
      }
    }
    const handle = await open(path, "r");
    try {
      // Pin the length to this descriptor so concurrent appends cannot advance our offset.
      const file = await handle.stat({ bigint: true });
      const tail = previous && file.dev === previous.dev && file.ino === previous.ino &&
        file.birthtimeNs === previous.birthtimeNs && file.size > previous.size ? cached : undefined;
      const start = Number(tail?.file?.size ?? 0);
      const bytes = Buffer.allocUnsafe(Number(file.size) - start);
      for (let at = 0; at < bytes.length;) {
        const { bytesRead } = await handle.read(bytes, at, bytes.length - at, start + at);
        if (!bytesRead) throw new Error("Session catalog truncated during read");
        at += bytesRead;
      }
      const raw = bytes.toString("utf8");
      const entries = tail?.entries ?? new Map<string, DiskSessionCatalogEntry>();
      let records = tail?.records ?? 0;
      let rebuild = (!tail && !raw.startsWith(VERSION + "\n")) || !raw.endsWith("\n");
      for (const line of raw.split(/\r?\n/)) {
        if (!line || line === VERSION) continue;
        const record = parseCatalogLine(line.trim(), sessionsDir);
        if (!record) { rebuild = true; continue; }
        records++;
        applyCatalogRecord(entries, record);
      }
      const compact = records >= 256 && records >= entries.size * 4;
      return { entries, file, records, rebuild, compact };
    } finally { await handle.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { entries: new Map(), records: 0, rebuild: true, compact: false };
  }
}

export function applyCatalogRecord(
  catalog: Map<string, DiskSessionCatalogEntry>,
  record: DiskSessionCatalogRecord,
): void {
  if (record.op === "delete") {
    catalog.delete(record.sessionId);
    return;
  }
  if (record.op === "upsert") {
    catalog.set(record.entry.sessionId, record.entry);
    return;
  }
  const current = catalog.get(record.sessionId);
  if (current === undefined) return;
  catalog.set(record.sessionId, {
    ...current,
    ...(record.title !== undefined ? { title: record.title ?? undefined } : {}),
    ...(record.updatedAt !== undefined ? { updatedAt: Math.max(current.updatedAt, record.updatedAt) } : {}),
    ...(record.durableState !== undefined ? { durableState: record.durableState } : {}),
    ...(record.usage !== undefined ? { usage: record.usage } : {}),
  });
}

function parseCatalogLine(line: string, sessionsDir: string): DiskSessionCatalogRecord | undefined {
  if (line === "") return undefined;
  try {
    const parsed = JSON.parse(line) as unknown;
    if (!isRecord(parsed) || !isSafeSessionId(parsed.sessionId ?? (isRecord(parsed.entry) ? parsed.entry.sessionId : undefined))) {
      return undefined;
    }
    if (parsed.op === "delete" && typeof parsed.sessionId === "string") {
      return { op: "delete", sessionId: parsed.sessionId };
    }
    if (parsed.op === "patch" && typeof parsed.sessionId === "string") {
      const durableState = parseDurableState(parsed.durableState);
      if (parsed.durableState !== undefined && durableState === undefined) return undefined;
      return {
        op: "patch",
        sessionId: parsed.sessionId,
        ...(typeof parsed.title === "string" || parsed.title === null ? { title: parsed.title } : {}),
        ...(typeof parsed.updatedAt === "number" ? { updatedAt: parsed.updatedAt } : {}),
        ...(durableState !== undefined ? { durableState } : {}),
        ...(isUsage(parsed.usage) ? { usage: parsed.usage } : {}),
      };
    }
    if (parsed.op !== "upsert" || !isRecord(parsed.entry)) return undefined;
    const entry = parsed.entry;
    if (
      typeof entry.sessionId !== "string" ||
      typeof entry.sessionDir !== "string" ||
      typeof entry.workDir !== "string" ||
      (entry.ownerKey !== undefined && typeof entry.ownerKey !== "string") ||
      (entry.deletedAt !== undefined && typeof entry.deletedAt !== "number") ||
      typeof entry.createdAt !== "number" ||
      typeof entry.updatedAt !== "number"
    ) return undefined;
    const durableState = parseDurableState(entry.durableState);
    if (durableState === undefined) return undefined;
    const sessionDir = resolve(entry.sessionDir);
    if (!isAbsolute(entry.sessionDir) || !isAbsolute(entry.workDir)) return undefined;
    if (!isPathInside(sessionsDir, sessionDir) || basename(sessionDir) !== entry.sessionId) return undefined;
    return {
      op: "upsert",
      entry: {
        sessionId: entry.sessionId,
        sessionDir,
        workDir: resolve(entry.workDir),
        ...(typeof entry.ownerKey === "string" ? { ownerKey: entry.ownerKey } : {}),
        ...(typeof entry.deletedAt === "number" ? { deletedAt: entry.deletedAt } : {}),
        ...(typeof entry.title === "string" ? { title: entry.title } : {}),
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        durableState,
        ...(isUsage(entry.usage) ? { usage: entry.usage } : {}),
      },
    };
  } catch {
    return undefined;
  }
}

function isUsage(value: unknown): value is Usage {
  return typeof value === "object" && value !== null && typeof (value as { totalTokens?: unknown }).totalTokens === "number";
}

function parseDurableState(value: unknown): DurableSessionState | undefined {
  return value === "idle" || value === "interrupted" ? value : undefined;
}

function isSafeSessionId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]+$/.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isPathInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}
