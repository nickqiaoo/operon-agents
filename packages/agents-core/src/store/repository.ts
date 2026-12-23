import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { CatalogSessionStore, type DurableSessionState, type SessionCatalogObserver } from "./catalog-store.ts";
import { DiskSessionStore } from "./disk-store.ts";
import { assertSessionLease, type SessionLease } from "./lock.ts";
import { MemoryStore } from "./log-store.ts";
import {
  appendSessionCatalogRecord, applyCatalogRecord, beginCatalogUpdate, loadSessionCatalog,
  pendingCatalogUpdates, replaceSessionCatalog, withCatalogWrite, withSessionWrite,
  type CatalogSnapshot,
  type DiskSessionCatalogEntry,
  type DiskSessionCatalogRecord,
} from "./session-catalog.ts";
import { AUDIT_ADDRESS, SESSION_USAGE_KEY, type SessionStore } from "./store.ts";
import type { Usage } from "../protocol/index.ts";
import { encodeWorkdirKey, normalizeWorkDir } from "./workdir-key.ts";

export interface SessionMeta {
  readonly id: string;
  readonly workDir: string;
  /** {@link CreateSessionInput.ownerKey} as stamped at create/fork time. */
  readonly ownerKey?: string;
  /** Set when the session was soft-deleted; the durable record is retained. */
  readonly deletedAt?: number;
  readonly title?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly durableState?: DurableSessionState;
}

export interface SessionSummary {
  readonly id: string;
  readonly workDir: string;
  /** {@link CreateSessionInput.ownerKey}; absent for sessions created without one. */
  readonly ownerKey?: string;
  /** When this session was soft-deleted, if it was. See {@link SessionRepository.delete}. */
  readonly deletedAt?: number;
  readonly title?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** Durable control state only. Live `running` belongs to the open HarnessSession. */
  readonly durableState: DurableSessionState;
  /**
   * The root agent's token usage over the session's whole life, as of its last finished turn —
   * readable without opening the session. Subagents' usage is not included (it is audited in
   * their own shards). A read model like the rest of the summary: absent until the first turn
   * ends, and possibly one turn behind after a crash, until the next turn ends.
   */
  readonly usage?: Usage;
}

export interface SessionHandle {
  /** Identity read by open(). Missing on older adapters, where the host falls back to get(). */
  readonly metadata?: Pick<SessionMeta, "ownerKey" | "title">;
  readonly id: string;
  readonly workDir: string;
  readonly createdAt: number;
  readonly store: SessionStore;
}

export interface CreateSessionInput {
  readonly lease?: SessionLease;
  readonly id?: string;
  readonly workDir: string;
  /**
   * Opaque partition key: which owner (tenant / account / workspace) a session belongs to.
   * The framework never interprets it — it stores it and filters `list()` by it, exactly as
   * `workDir` partitions a local deployment by project directory. A server serving many users
   * passes one key per user, so `list()` structurally cannot return another user's sessions.
   *
   * Pass the authenticated key to point operations too. Omitting it grants host-level access.
   */
  readonly ownerKey?: string;
  readonly title?: string;
}

export interface ForkSessionInput {
  /** Restrict the source independently of the destination. */
  readonly sourceOwnerKey?: string;
  readonly id?: string;
  /** Defaults to the source session's key, so a fork stays in its owner's partition. */
  readonly ownerKey?: string;
  readonly title?: string;
}

export interface ListSessionsFilter {
  readonly workDir?: string;
  /** Return only sessions stamped with this {@link CreateSessionInput.ownerKey}. */
  readonly ownerKey?: string;
  /** Include soft-deleted sessions. Default false — enumeration hides them. */
  readonly includeDeleted?: boolean;
}

export interface SessionOwnerFilter {
  readonly ownerKey?: string;
}

export interface OpenSessionOptions extends SessionOwnerFilter {
  readonly lease?: SessionLease;
  /**
   * Open a soft-deleted session anyway. Default false: opening is what makes a session
   * RUNNABLE, and a deleted session must not accept new work. Audit and purge tooling that
   * needs to read the log passes true.
   */
  readonly includeDeleted?: boolean;
}

export interface DeleteSessionOptions extends SessionOwnerFilter {
  readonly lease?: SessionLease;
  /**
   * Destroy the durable record instead of marking it deleted. Irreversible, and the only
   * way to reclaim the storage. Retention policy is the caller's; the repository just obeys.
   */
  readonly purge?: boolean;
}

/**
 * Soft delete, in three rules that hold for every implementation:
 *
 *   `list()`  HIDES a deleted session   — enumeration should not surface it.
 *   `get()`   RETURNS it, `deletedAt` set — a point lookup asked for this exact id; hiding
 *                                           it would lose the fact that it once existed.
 *   `open()`  REFUSES it                 — opening is what makes a session runnable, and a
 *                                           deleted session must never accept new work.
 *
 * `delete()` marks; `delete(id, { purge: true })` destroys. Nothing expires on its own —
 * retention is a policy the host runs, not something the repository decides.
 */
export interface SessionRepository {
  /** Opt in only for shared storage which atomically fences writes made through leased handles. */
  readonly distributed?: boolean;
  create(input: CreateSessionInput): Promise<SessionHandle>;
  open(id: string, options?: OpenSessionOptions): Promise<SessionHandle | undefined>;
  /** Read one catalog row without scanning the full session list or opening a runtime. */
  get(id: string, options?: SessionOwnerFilter): Promise<SessionSummary | undefined>;
  list(filter?: ListSessionsFilter): Promise<readonly SessionSummary[]>;
  fork(sourceId: string, input?: ForkSessionInput): Promise<SessionHandle>;
  delete(id: string, options?: DeleteSessionOptions): Promise<void>;
  /** Clear a soft delete. No-op when the session is absent or was never deleted. */
  restore(id: string, options?: SessionOwnerFilter): Promise<void>;
  /** Set (or clear, with an empty string) the session's title. No-op when the session is absent. */
  rename(id: string, title: string, options?: SessionOwnerFilter): Promise<void>;
}

export class SessionRepositoryNotFoundError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(`session "${sessionId}" not found`);
    this.name = "SessionRepositoryNotFoundError";
    this.sessionId = sessionId;
  }
}

export class SessionRepositoryConflictError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(`session "${sessionId}" already exists`);
    this.name = "SessionRepositoryConflictError";
    this.sessionId = sessionId;
  }
}

const SESSION_ID_RE = /^[a-zA-Z0-9_-]+$/;
let idCounter = 0;

export function generateSessionId(): string {
  idCounter += 1;
  return `s${Date.now().toString(36)}-${idCounter.toString(36)}`;
}

function assertSafeSessionId(id: string): void {
  if (!SESSION_ID_RE.test(id)) {
    throw new Error(`invalid session id "${id}" — only [A-Za-z0-9_-] allowed`);
  }
}

// Repository-owned stores maintain this summary after successful log/KV writes.
function summaryFromMeta(meta: SessionMeta): SessionSummary {
  return {
    id: meta.id,
    workDir: meta.workDir,
    ownerKey: meta.ownerKey,
    deletedAt: meta.deletedAt,
    title: meta.title,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    durableState: meta.durableState ?? "idle",
  };
}

export class MemorySessionRepository implements SessionRepository {
  private readonly sessions = new Map<string, { handle: SessionHandle; meta: SessionMeta; usage?: Usage }>();

  async create(input: CreateSessionInput): Promise<SessionHandle> {
    const id = input.id ?? generateSessionId();
    if (input.lease) assertSessionLease(input.lease, id);
    assertSafeSessionId(id);
    const now = Date.now();
    const workDir = normalizeWorkDir(input.workDir);
    const meta: SessionMeta = { id, workDir, ownerKey: input.ownerKey, title: input.title, createdAt: now, updatedAt: now, durableState: "idle" };
    const raw = new MemoryStore();
    await raw.putState("meta", meta);
    const store = new CatalogSessionStore(raw, this.memoryObserver(id));
    const handle: SessionHandle = { id, workDir, createdAt: now, store };
    // Commit the fully initialized entry in one synchronous check-and-set.
    if (this.sessions.has(id)) throw new SessionRepositoryConflictError(id);
    this.sessions.set(id, { handle, meta });
    return handle;
  }

  async open(id: string, options?: OpenSessionOptions): Promise<SessionHandle | undefined> {
    if (options?.lease) assertSessionLease(options.lease, id);
    const entry = this.sessions.get(id);
    if (entry === undefined || (options?.ownerKey !== undefined && entry.meta.ownerKey !== options.ownerKey)) return undefined;
    if (entry.meta.deletedAt !== undefined && options?.includeDeleted !== true) return undefined;
    return { ...entry.handle, metadata: { ownerKey: entry.meta.ownerKey, title: entry.meta.title } };
  }

  async get(id: string, options?: SessionOwnerFilter): Promise<SessionSummary | undefined> {
    const entry = this.sessions.get(id);
    return entry === undefined || (options?.ownerKey !== undefined && entry.meta.ownerKey !== options.ownerKey) ? undefined : withUsage(summaryFromMeta(entry.meta), entry.usage);
  }

  async list(filter?: ListSessionsFilter): Promise<readonly SessionSummary[]> {
    const wanted = filter?.workDir !== undefined ? normalizeWorkDir(filter.workDir) : undefined;
    const owner = filter?.ownerKey;
    const deleted = filter?.includeDeleted === true;
    return [...this.sessions.values()]
      .filter(({ meta }) =>
        (wanted === undefined || meta.workDir === wanted)
        && (owner === undefined || meta.ownerKey === owner)
        && (deleted || meta.deletedAt === undefined))
      .map(({ meta, usage }) => withUsage(summaryFromMeta(meta), usage))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async fork(sourceId: string, input?: ForkSessionInput): Promise<SessionHandle> {
    const source = this.sessions.get(sourceId);
    // A deleted session is not a valid fork source — the copy would outlive the delete.
    if (source === undefined || source.meta.deletedAt !== undefined || (input?.sourceOwnerKey !== undefined && source.meta.ownerKey !== input.sourceOwnerKey)) throw new SessionRepositoryNotFoundError(sourceId);
    const forked = await this.create({
      id: input?.id,
      workDir: source.meta.workDir,
      ownerKey: input?.ownerKey ?? source.meta.ownerKey,
      title: input?.title ?? source.meta.title,
    });
    const target = forked.store;
    // Copy each address's log in append order (NOT the time-merged no-filter stream) so each
    // shard's linear record sequence is reconstructed exactly, not interleaved across shards.
    const addresses = new Set<string>();
    for await (const record of source.handle.store.readRecords()) addresses.add(record.address ?? "main");
    // A read without an address leaves the audit shard out; the fork carries it all the same.
    addresses.add(AUDIT_ADDRESS);
    for (const address of addresses) {
      for await (const record of source.handle.store.readRecords({ address })) await target.appendRecord(record);
    }
    // The log copy above carries everything reduce-derived (subagents, workflows, plan mode);
    // KV is copied in FULL — bg:* task ledgers, goal, tasklist:hwm etc. live only in KV, so an
    // enumerated-handles subset would fork a session missing them (Disk cp's the whole dir and
    // Pg/Redis copy all state rows; Memory must match). The fallback list covers only stores
    // that predate listStateKeys.
    const keys = (await source.handle.store.listStateKeys?.()) ?? ["interrupt", "cron"];
    for (const key of keys) {
      if (key === "meta") continue; // create() above stamped the fork's own meta
      const value = await source.handle.store.getState(key);
      if (value !== null) await target.putState(key, value);
    }
    // The fork's log is a copy, so its running usage is the source's.
    const forkedEntry = this.sessions.get(forked.id);
    if (forkedEntry !== undefined && source.usage !== undefined) forkedEntry.usage = source.usage;
    return forked;
  }

  async delete(id: string, options?: DeleteSessionOptions): Promise<void> {
    if (options?.lease) assertSessionLease(options.lease, id);
    if (options?.ownerKey !== undefined && this.sessions.get(id)?.meta.ownerKey !== options.ownerKey) return;
    if (options?.purge === true) {
      this.sessions.delete(id);
      return;
    }
    const entry = this.sessions.get(id);
    if (entry === undefined || entry.meta.deletedAt !== undefined) return;
    const deletedAt = Date.now();
    entry.meta = { ...entry.meta, deletedAt, updatedAt: deletedAt };
    await entry.handle.store.putState("meta", entry.meta);
  }

  async restore(id: string, options?: SessionOwnerFilter): Promise<void> {
    const entry = this.sessions.get(id);
    if (entry === undefined || entry.meta.deletedAt === undefined || (options?.ownerKey !== undefined && entry.meta.ownerKey !== options.ownerKey)) return;
    const { deletedAt: _dropped, ...rest } = entry.meta;
    entry.meta = { ...rest, updatedAt: Date.now() };
    await entry.handle.store.putState("meta", entry.meta);
  }

  async rename(id: string, title: string, options?: SessionOwnerFilter): Promise<void> {
    const entry = this.sessions.get(id);
    if (entry === undefined || (options?.ownerKey !== undefined && entry.meta.ownerKey !== options.ownerKey)) return;
    const { title: _dropped, ...rest } = entry.meta;
    entry.meta = { ...rest, ...(title.length > 0 ? { title } : {}), updatedAt: Date.now() };
    await entry.handle.store.putState("meta", entry.meta);
  }

  private memoryObserver(id: string): SessionCatalogObserver {
    const patch = (values: Partial<SessionMeta>): void => {
      const current = this.sessions.get(id);
      if (current === undefined) return;
      current.meta = { ...current.meta, ...values };
    };
    return {
      activity: (at) => patch({ updatedAt: at }),
      durableState: (durableState, at) => patch({ durableState, updatedAt: at }),
      metadata: (value, at) => {
        const meta = asSessionMeta(value);
        patch({ ...(meta?.title !== undefined ? { title: meta.title } : {}), updatedAt: at });
      },
      usage: (usage) => {
        const current = this.sessions.get(id);
        if (current !== undefined) current.usage = usage;
      },
    };
  }
}

function withUsage(summary: SessionSummary, usage: Usage | undefined): SessionSummary {
  return usage === undefined ? summary : { ...summary, usage };
}

const CATALOG_CHECK_APPENDS = 256;

export class DiskSessionRepository implements SessionRepository {
  private readonly sessionsDir: string;
  private catalog?: CatalogSnapshot;
  private catalogRead: Promise<void> = Promise.resolve();
  private catalogWrite: Promise<void> = Promise.resolve();
  private appended = 0;
  private readonly pendingActivity = new Map<string, number>();
  private activityTimer?: ReturnType<typeof setTimeout>;

  constructor(homeDir: string) {
    this.sessionsDir = resolve(homeDir, "sessions");
  }

  async create(input: CreateSessionInput): Promise<SessionHandle> {
    return this.createDisk(input);
  }

  private async createDisk(input: CreateSessionInput, source?: DiskSessionCatalogEntry): Promise<SessionHandle> {
    const id = input.id ?? generateSessionId();
    if (input.lease) assertSessionLease(input.lease, id);
    assertSafeSessionId(id);
    const workDir = normalizeWorkDir(input.workDir);
    const group = join(this.sessionsDir, encodeWorkdirKey(workDir));
    const dir = join(group, id);
    const now = Date.now();
    const raw = this.indexedStore(dir);
    const meta: SessionMeta = { id, workDir, ownerKey: input.ownerKey, title: input.title,
      createdAt: now, updatedAt: now, durableState: source?.durableState ?? "idle" };
    await raw.initialize(meta, async () => {
      // Always refresh inside the id lock. An exclusive mkdir alone only protects one project.
      if ((await this.ensureCatalog()).has(id)) throw new SessionRepositoryConflictError(id);
      await mkdir(group, { recursive: true, mode: 0o700 });
      try { await mkdir(dir, { mode: 0o700 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new SessionRepositoryConflictError(id);
        throw error;
      }
    }, source && this.indexedStore(source.sessionDir));
    return { id, workDir, createdAt: now, store: this.diskStore(id, raw) };
  }

  async open(id: string, options?: OpenSessionOptions): Promise<SessionHandle | undefined> {
    if (options?.lease) assertSessionLease(options.lease, id);
    const entry = (await this.ensureCatalog()).get(id);
    if (entry === undefined || (options?.ownerKey !== undefined && entry.ownerKey !== options.ownerKey)) return undefined;
    if (entry.deletedAt !== undefined && options?.includeDeleted !== true) return undefined;
    return { id, metadata: { ownerKey: entry.ownerKey, title: entry.title }, workDir: entry.workDir, createdAt: entry.createdAt, store: this.diskStore(id, this.indexedStore(entry.sessionDir)) };
  }

  async get(id: string, options?: SessionOwnerFilter): Promise<SessionSummary | undefined> {
    await this.flushActivity();
    const entry = (await this.ensureCatalog()).get(id);
    return entry === undefined || (options?.ownerKey !== undefined && entry.ownerKey !== options.ownerKey) ? undefined : summaryFromCatalog(entry);
  }

  async list(filter?: ListSessionsFilter): Promise<readonly SessionSummary[]> {
    await this.flushActivity();
    const wanted = filter?.workDir !== undefined ? normalizeWorkDir(filter.workDir) : undefined;
    const owner = filter?.ownerKey;
    const deleted = filter?.includeDeleted === true;
    return [...(await this.ensureCatalog()).values()]
      .filter((entry) =>
        (wanted === undefined || entry.workDir === wanted)
        && (owner === undefined || entry.ownerKey === owner)
        && (deleted || entry.deletedAt === undefined))
      .map(summaryFromCatalog)
      .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
  }

  async fork(sourceId: string, input?: ForkSessionInput): Promise<SessionHandle> {
    const source = (await this.ensureCatalog()).get(sourceId);
    if (source === undefined || source.deletedAt !== undefined || (input?.sourceOwnerKey !== undefined && source.ownerKey !== input.sourceOwnerKey)) throw new SessionRepositoryNotFoundError(sourceId);

    return this.createDisk({
      id: input?.id,
      workDir: source.workDir,
      ownerKey: input?.ownerKey ?? source.ownerKey,
      title: input?.title ?? source.title,
    }, source);
  }

  async delete(id: string, options?: DeleteSessionOptions): Promise<void> {
    if (options?.lease) assertSessionLease(options.lease, id);
    const entry = (await this.ensureCatalog()).get(id);
    if (entry === undefined || (options?.ownerKey !== undefined && entry.ownerKey !== options.ownerKey)) return;
    if (options?.purge === true) {
      return withSessionWrite(entry.sessionDir, async marker => {
        const current = (await this.ensureCatalog()).get(id);
        if (current?.sessionDir !== entry.sessionDir || current.createdAt !== entry.createdAt || current.ownerKey !== entry.ownerKey) return;
        const complete = await beginCatalogUpdate(entry.sessionDir, marker);
        await rm(entry.sessionDir, { recursive: true, force: true });
        await this.writeCatalog({ op: "delete", sessionId: id });
        await complete?.();
      });
    }
    if (entry.deletedAt !== undefined) return;
    const deletedAt = Date.now();
    // The session directory is authoritative on reconcile, so the mark goes into `meta` too —
    // a catalog rebuilt from disk must not resurrect a deleted session as live.
    await this.markDiskMeta(entry, { deletedAt });
  }

  async restore(id: string, options?: SessionOwnerFilter): Promise<void> {
    const entry = (await this.ensureCatalog()).get(id);
    if (entry === undefined || (options?.ownerKey !== undefined && entry.ownerKey !== options.ownerKey) || entry.deletedAt === undefined) return;
    await this.markDiskMeta(entry, { deletedAt: undefined });
  }

  async rename(id: string, title: string, options?: SessionOwnerFilter): Promise<void> {
    const entry = (await this.ensureCatalog()).get(id);
    if (entry === undefined || (options?.ownerKey !== undefined && entry.ownerKey !== options.ownerKey)) return;
    await this.markDiskMeta(entry, { title: title || undefined });
  }

  private async markDiskMeta(entry: DiskSessionCatalogEntry, patch: Pick<SessionMeta, "deletedAt" | "title">): Promise<void> {
    await this.indexedStore(entry.sessionDir).updateMeta(previous => {
      const meta = asSessionMeta(previous);
      if (!meta || meta.id !== entry.sessionId) throw new Error("Missing or invalid session metadata for " + entry.sessionId);
      return { ...meta, ...patch, updatedAt: Date.now() };
    });
  }

  private diskStore(id: string, raw: DiskSessionStore): SessionStore {
    return new CatalogSessionStore(raw, {
      activity: (at) => this.scheduleActivity(id, at),
      // The raw store indexes the exact committed state inside its write lock.
      durableState: () => {},
      metadata: () => {},
      usage: () => {},
      flush: async () => {
        await this.flushActivity();
        await this.catalogWrite;
      },
    });
  }

  private indexedStore(dir: string): DiskSessionStore {
    return new DiskSessionStore(dir, {
      indexState: async state => {
        const entry = diskEntry(dir, state.meta, state.interrupt, state[SESSION_USAGE_KEY], Date.now());
        await this.writeCatalog({ op: "upsert", entry });
      },
    });
  }

  private ensureCatalog(): Promise<Map<string, DiskSessionCatalogEntry>> {
    // Serialize updates to the cached map. Each call observes completed writes
    // from other repositories, including ones that raced an earlier read.
    const run = this.catalogRead.then(() => this.loadCatalog());
    this.catalogRead = run.then(() => undefined, () => { this.catalog = undefined; });
    return run;
  }

  private async loadCatalog() {
    const pending = await pendingCatalogUpdates(this.sessionsDir);
    const snapshot = this.catalog = await loadSessionCatalog(this.sessionsDir, this.catalog);
    const repair = snapshot.rebuild || pending.dirs.size > 0;
    if (!repair && !snapshot.compact) return snapshot.entries;
    try { return await this.refreshCatalog(); }
    catch (error) {
      if (!repair && ["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "")) return snapshot.entries;
      throw error;
    }
  }

  private async refreshCatalog() {
    return withCatalogWrite(this.sessionsDir, async append => {
      // A competing writer may already have repaired or compacted the catalog.
      const pending = await pendingCatalogUpdates(this.sessionsDir);
      const { entries, rebuild, compact } = this.catalog = await loadSessionCatalog(this.sessionsDir, this.catalog);
      const catalog = rebuild ? new Map<string, DiskSessionCatalogEntry>() : entries;
      const dirs = rebuild ? await discoverSessionDirs(this.sessionsDir) : pending.dirs;
      for (const dir of dirs) {
        const change = await this.recoverEntry(dir, entries);
        if (!change) continue;
        if (!rebuild) await append(change);
        applyCatalogRecord(catalog, change);
      }
      if (rebuild) this.catalog = await replaceSessionCatalog(this.sessionsDir, catalog);
      else if (compact) {
        // The existing log is valid. A failed optional rewrite can wait for the next open.
        this.catalog = await replaceSessionCatalog(this.sessionsDir, catalog).catch(() => this.catalog);
      }
      await pending.clear();
      return catalog;
    });
  }

  private async recoverEntry(dir: string, entries: Map<string, DiskSessionCatalogEntry>): Promise<DiskSessionCatalogRecord | undefined> {
    const id = basename(dir);
    if (!await pathExists(dir)) {
      return entries.get(id)?.sessionDir === dir ? { op: "delete", sessionId: id } : undefined;
    }
    const store = new DiskSessionStore(dir);
    const release = store.beginStateSnapshot();
    try {
      const meta = await store.getState("meta");
      // An interrupted creation may have left only an empty directory.
      if (!meta && !entries.has(id)) return;
      const entry = diskEntry(dir, meta, await store.getState("interrupt"), await store.getState(SESSION_USAGE_KEY),
        Math.max(entries.get(id)?.updatedAt ?? 0, await store.lastActivityMs()));
      return { op: "upsert", entry };
    } finally { release(); }
  }

  /** Activity is high-frequency and lossy-safe; coalesce it while state transitions stay immediate. */
  private scheduleActivity(id: string, at: number): void {
    this.pendingActivity.set(id, Math.max(this.pendingActivity.get(id) ?? 0, at));
    if (this.activityTimer !== undefined) return;
    this.activityTimer = setTimeout(() => {
      this.activityTimer = undefined;
      void this.flushActivity().catch(() => undefined);
    }, 100);
    this.activityTimer.unref?.();
  }

  private async flushActivity(): Promise<void> {
    if (this.activityTimer !== undefined) {
      clearTimeout(this.activityTimer);
      this.activityTimer = undefined;
    }
    const pending = [...this.pendingActivity];
    this.pendingActivity.clear();
    for (const [id, updatedAt] of pending) await this.writeCatalog({ op: "patch", sessionId: id, updatedAt });
  }

  private async writeCatalog(record: DiskSessionCatalogRecord): Promise<void> {
    // The next reader folds our append and any interleaved writes together.
    const run = this.catalogWrite.then(async () => {
      await appendSessionCatalogRecord(this.sessionsDir, record);
      // Nobody may read the catalog for days in a process that only runs sessions. Look at its
      // size now and then; a rewrite needs several appends per entry, so it stays amortized.
      if (++this.appended % CATALOG_CHECK_APPENDS === 0) await this.ensureCatalog().catch(() => undefined);
    });
    this.catalogWrite = run.then(() => undefined, () => undefined);
    await run;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function diskEntry(dir: string, raw: unknown, interrupt: unknown, usage: unknown, at: number): DiskSessionCatalogEntry {
  const meta = asSessionMeta(raw);
  if (!meta || meta.id !== basename(dir)) throw new Error("Missing or invalid metadata in " + join(dir, "state.json"));
  return {
    sessionId: meta.id, sessionDir: dir, workDir: normalizeWorkDir(meta.workDir),
    ...(meta.ownerKey !== undefined && { ownerKey: meta.ownerKey }),
    ...(meta.title !== undefined && { title: meta.title }),
    ...(meta.deletedAt !== undefined && { deletedAt: meta.deletedAt }),
    createdAt: meta.createdAt, updatedAt: Math.max(at, meta.updatedAt),
    durableState: interrupt == null ? "idle" : "interrupted",
    ...(usage && typeof usage === "object" && "totalTokens" in usage ? { usage: usage as Usage } : {}),
  };
}

function summaryFromCatalog(entry: DiskSessionCatalogEntry): SessionSummary {
  return {
    id: entry.sessionId,
    workDir: entry.workDir,
    ...(entry.ownerKey !== undefined ? { ownerKey: entry.ownerKey } : {}),
    ...(entry.deletedAt !== undefined ? { deletedAt: entry.deletedAt } : {}),
    ...(entry.title !== undefined ? { title: entry.title } : {}),
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    durableState: entry.durableState,
    ...(entry.usage !== undefined ? { usage: entry.usage } : {}),
  };
}

function asSessionMeta(value: unknown): SessionMeta | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const meta = value as Partial<SessionMeta>;
  return typeof meta.id === "string"
    && typeof meta.workDir === "string"
    && (meta.ownerKey === undefined || typeof meta.ownerKey === "string")
    && (meta.deletedAt === undefined || typeof meta.deletedAt === "number")
    && typeof meta.createdAt === "number"
    && typeof meta.updatedAt === "number"
    ? meta as SessionMeta
    : undefined;
}

async function discoverSessionDirs(sessionsDir: string): Promise<string[]> {
  let groups;
  try {
    groups = await readdir(sessionsDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const result: string[] = [];
  for (const group of groups) {
    if (!group.isDirectory() || group.name.startsWith(".")) continue;
    const groupDir = join(sessionsDir, group.name);
    let sessions;
    try {
      sessions = await readdir(groupDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const session of sessions) {
      if (session.isDirectory() && SESSION_ID_RE.test(session.name)) result.push(join(groupDir, session.name));
    }
  }
  return result;
}
