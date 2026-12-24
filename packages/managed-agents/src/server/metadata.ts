import { mkdir, readFile, readdir, rm, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import type { AgentRef, EnvironmentRef } from "../protocol/types.ts";

export interface ManagedSessionMetadata {
  readonly title?: string;
  /** Stable, opaque ID supplied by the host and compared only for equality. Use a team ID for team isolation. */
  readonly userId?: string;
  readonly archivedAt?: number;
  /** Soft-deleted through the API. Retained until the host purges it. */
  readonly deletedAt?: number;
  readonly sessionId: string;
  readonly agent: AgentRef;
  readonly environment: EnvironmentRef;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SessionScope { readonly userId?: string }
export interface SessionCursor { readonly createdAt: number; readonly sessionId: string }
export interface SessionListQuery extends SessionScope {
  readonly limit: number;
  readonly order: "asc" | "desc";
  readonly cursor?: SessionCursor;
}
export interface SessionPage {
  readonly data: readonly ManagedSessionMetadata[];
  readonly next?: SessionCursor;
}
export interface SessionPatch {
  readonly title?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ManagedSessionStore {
  /** True for a catalog shared by all API replicas and workers. */
  readonly distributed?: boolean;
  /** Claim a globally unique id before the worker creates the runtime. */
  create(session: ManagedSessionMetadata): Promise<boolean>;
  get(id: string, scope?: SessionScope & { readonly includeDeleted?: boolean }): Promise<ManagedSessionMetadata | undefined>;
  list(query: SessionListQuery): Promise<SessionPage>;
  update(id: string, patch: SessionPatch, scope?: SessionScope): Promise<void>;
  archive(id: string, scope?: SessionScope): Promise<void>;
  markDeleted(id: string, scope?: SessionScope): Promise<boolean>;
  /** Physical removal for a host's explicit retention policy. */
  purge(id: string): Promise<void>;
}

export function sessionPage(rows: readonly ManagedSessionMetadata[], limit: number): SessionPage {
  const data = rows.slice(0, limit);
  const last = data.at(-1);
  return rows.length > limit && last ? { data, next: { createdAt: last.createdAt, sessionId: last.sessionId } } : { data };
}

function compare(a: SessionCursor, b: SessionCursor): number {
  return a.createdAt - b.createdAt || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0);
}

// Local stores serialize read/modify/write. SQL stores use column-level updates instead.
abstract class LocalSessionStore implements ManagedSessionStore {
  protected abstract read(id: string): Promise<ManagedSessionMetadata | undefined>;
  protected abstract records(): Promise<Map<string, ManagedSessionMetadata>>;
  protected abstract write(row: ManagedSessionMetadata, create: boolean): Promise<boolean>;
  protected abstract remove(id: string): Promise<void>;
  private tail: Promise<void> = Promise.resolve();

  private serialize<T>(run: () => Promise<T>): Promise<T> {
    const result = this.tail.then(run);
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  async get(id: string, scope: SessionScope & { readonly includeDeleted?: boolean } = {}) {
    const row = await this.read(id);
    if (!row || (!scope.includeDeleted && row.deletedAt !== undefined) ||
        (scope.userId !== undefined && row.userId !== scope.userId)) return undefined;
    return structuredClone(row);
  }

  async list({ userId, cursor, order, limit }: SessionListQuery): Promise<SessionPage> {
    const sign = order === "desc" ? -1 : 1;
    const rows = [...(await this.records()).values()]
      .filter(m => m.deletedAt === undefined && (userId === undefined || m.userId === userId)
        && (!cursor || sign * compare(m, cursor) > 0))
      .sort((a, b) => sign * compare(a, b));
    return structuredClone(sessionPage(rows, limit));
  }

  create(row: ManagedSessionMetadata) {
    return this.serialize(() => this.write(row, true));
  }

  private change(id: string, scope: SessionScope | undefined, apply: (row: ManagedSessionMetadata) => ManagedSessionMetadata) {
    return this.serialize(async () => {
      const row = await this.get(id, scope);
      if (!row) return false;
      return this.write(apply(row), false);
    });
  }

  async update(id: string, patch: SessionPatch, scope?: SessionScope) {
    await this.change(id, scope, row => ({
      ...row,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.metadata !== undefined ? { metadata: patch.metadata } : {}),
      updatedAt: Date.now(),
    }));
  }

  async archive(id: string, scope?: SessionScope) {
    const now = Date.now();
    await this.change(id, scope, row => row.archivedAt !== undefined ? row : { ...row, archivedAt: now, updatedAt: now });
  }

  markDeleted(id: string, scope?: SessionScope) {
    return this.change(id, scope, row => ({ ...row, deletedAt: Date.now() }));
  }

  purge(id: string) {
    return this.serialize(async () => {
      if ((await this.read(id))?.deletedAt === undefined) return;
      await this.remove(id);
    });
  }
}

export class MemoryManagedSessionStore extends LocalSessionStore {
  private readonly values = new Map<string, ManagedSessionMetadata>();
  protected async records() { return this.values; }
  protected async read(id: string) { return this.values.get(id); }
  protected async write(row: ManagedSessionMetadata, create: boolean) {
    if (create && this.values.has(row.sessionId)) return false;
    this.values.set(row.sessionId, structuredClone(row));
    return true;
  }
  protected async remove(id: string) { this.values.delete(id); }
}

const SAFE_SESSION_ID = /^[A-Za-z0-9_-]+$/;

/** Single-process disk store. Shares the same scoped, paged API as the database adapters. */
export class DiskManagedSessionStore extends LocalSessionStore {
  private readonly directory: string;
  private all?: Promise<Map<string, ManagedSessionMetadata>>;

  constructor(directory: string) {
    super();
    this.directory = directory;
  }

  protected records() { return this.all ??= this.loadAll(); }

  // A worker opening a single session never needs to enumerate other users' files.
  protected async read(id: string) {
    if (!SAFE_SESSION_ID.test(id)) return undefined;
    if (this.all) return (await this.all).get(id);
    try {
      const row = JSON.parse(await readFile(this.path(id), "utf8")) as ManagedSessionMetadata;
      return row.sessionId === id ? row : undefined;
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") return undefined;
      throw error;
    }
  }

  protected async write(row: ManagedSessionMetadata, create: boolean) {
    await mkdir(this.directory, { recursive: true });
    const path = this.path(row.sessionId);
    const body = JSON.stringify(row) + "\n";
    if (create) {
      try { await writeFile(path, body, { mode: 0o600, flag: "wx" }); }
      catch (error) { if (isNodeError(error) && error.code === "EEXIST") return false; throw error; }
    } else {
      const temporary = path + "." + crypto.randomUUID() + ".tmp";
      await writeFile(temporary, body, { mode: 0o600 });
      await rename(temporary, path);
    }
    if (this.all) (await this.all).set(row.sessionId, structuredClone(row));
    return true;
  }

  protected async remove(id: string) {
    await rm(this.path(id), { force: true });
    if (this.all) (await this.all).delete(id);
  }

  private async loadAll(): Promise<Map<string, ManagedSessionMetadata>> {
    let names: string[];
    try { names = await readdir(this.directory); }
    catch (error) { if (isNodeError(error) && error.code === "ENOENT") return new Map(); throw error; }
    const rows = new Map<string, ManagedSessionMetadata>();
    for (const name of names.filter(name => name.endsWith(".json"))) {
      try {
        const row = JSON.parse(await readFile(join(this.directory, name), "utf8")) as ManagedSessionMetadata;
        if (row.sessionId + ".json" === name) rows.set(row.sessionId, row);
      } catch (error) {
        if (error instanceof SyntaxError || (isNodeError(error) && error.code === "ENOENT")) continue;
        throw error;
      }
    }
    return rows;
  }

  private path(id: string) {
    if (!SAFE_SESSION_ID.test(id)) throw new Error("Invalid session id");
    return join(this.directory, id + ".json");
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
