import { beginCatalogUpdate, withSessionWrite } from "./session-catalog.ts";
import { parseLogLines, readLogWindow, repairLogTail, type StoredDiskRecord } from "./disk-lines.ts";
import { createHash, randomBytes } from "node:crypto";
import { appendFile, cp, mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BlobStore, offloadRecord, rehydrateRecord } from "./blob-store.ts";
import { assertPageLimit, compareSequence, pageRecords, parseSequence } from "./log-store.ts";
import { migrateRecord, WIRE_PROTOCOL_VERSION, WIRE_VERSION_KEY } from "./migrate.ts";
import {
  type AgentRecord,
  AUDIT_ADDRESS,
  DEFAULT_ADDRESS,
  isCheckpointRecord,
  SESSION_USAGE_KEY,
  type ReadRecordPageOptions,
  type ReadRecordsFilter,
  type RecordPage,
  type SessionStore,
  type StateKey,
  type StoredAgentRecord,
} from "./store.ts";

const AGENTS_DIR = "agents";
const BLOBS_DIR = "blobs";
const LOG_FILE = "log.jsonl";
const STATE_FILE = "state.json";

export interface DiskSessionStoreOptions {
  /** Inline image data (base64) longer than this is offloaded to a blob. Default 4096. */
  readonly blobThreshold?: number;
  /** @internal Update the repository index after committing a change to its source fields. */
  readonly indexState?: (state: Readonly<Record<string, unknown>>) => Promise<void>;
}

export class DiskSessionStore implements SessionStore {
  private readonly sessionDir: string;
  private readonly blobStore: BlobStore;
  // The wire version this log was written at; cached after first read.
  private versionCache: number | undefined;
  // Whether we've reconciled the log to the current wire version this process.
  private upgraded = false;
  // Addresses whose shard has been checked for the leading `metadata` record this process.
  private readonly metadataChecked = new Set<string>();
  // Serializes state.json read-modify-write across concurrent putState/deleteState calls.
  private readonly indexState?: DiskSessionStoreOptions["indexState"];
  private static readonly stateWrites = new Map<string, Promise<void>>();
  // One sequence space spans every shard. Keeping allocation + append in this chain makes
  // the sequence order identical to durable append order within this store instance.
  private logWrite: Promise<void> = Promise.resolve();
  private lastSequence: bigint | undefined;

  constructor(sessionDir: string, options: DiskSessionStoreOptions = {}) {
    this.sessionDir = sessionDir;
    this.indexState = options.indexState;
    this.blobStore = new BlobStore({ blobsDir: join(sessionDir, BLOBS_DIR), threshold: options.blobThreshold });
  }

  storageDir(): string {
    return this.sessionDir;
  }

  /**
   * Best-effort "last written" time: the newest mtime among state.json and the shard logs,
   * which appendRecord/putState touch. Advances with activity — unlike the meta's stored
   * updatedAt, stamped once at create. The repository's list() uses this for "most recently
   * active" ordering. 0 if nothing is on disk yet.
   */
  async lastActivityMs(): Promise<number> {
    let latest = 0;
    const consider = async (p: string): Promise<void> => {
      try {
        const s = await stat(p);
        if (s.mtimeMs > latest) latest = s.mtimeMs;
      } catch {
        /* missing — ignore */
      }
    };
    await consider(join(this.sessionDir, STATE_FILE));
    try {
      const shards = await readdir(join(this.sessionDir, AGENTS_DIR), { withFileTypes: true });
      for (const entry of shards) {
        if (entry.isDirectory()) await consider(join(this.sessionDir, AGENTS_DIR, entry.name, LOG_FILE));
      }
    } catch {
      /* no shards yet — ignore */
    }
    return latest;
  }

  appendRecord(record: AgentRecord): Promise<string> {
    return this.withLogLock(async () => {
      await this.ensureCurrentVersion();
      const address = record.address ?? DEFAULT_ADDRESS;
      const dir = join(this.sessionDir, AGENTS_DIR, shardName(address));
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (!this.metadataChecked.has(address)) {
        await repairLogTail(join(dir, LOG_FILE));
        if (record.type !== "metadata") await this.ensureMetadata(address, dir);
        this.metadataChecked.add(address);
      }
      const stamped: AgentRecord = record.time !== undefined ? record : { ...record, time: Date.now() };
      const stored = await offloadRecord(stamped, this.blobStore);
      if (!isCheckpointRecord(record)) return this.appendStored(dir, stored);
      // Index the shard's newest checkpoint by BYTE OFFSET, so a replay reads the file from
      // there rather than from the top. Written after the line: a crash in between leaves the
      // index at an older checkpoint, which is still a valid place to start.
      const offset = await fileSize(join(dir, LOG_FILE));
      const sequence = await this.appendStored(dir, stored);
      await this.putState(checkpointOffsetKey(shardName(address)), { sequence, offset } satisfies CheckpointOffset);
      return sequence;
    });
  }

  async *readRecords(filter?: ReadRecordsFilter): AsyncIterable<AgentRecord> {
    const shards = filter?.address !== undefined ? [shardName(filter.address)] : await this.conversationShards();
    if (filter?.fromCheckpoint === true) {
      const all: StoredAgentRecord[] = [];
      for (const shard of shards) {
        const tail = await this.readFromCheckpoint(shard);
        if (tail !== undefined) all.push(...tail);
        else for await (const item of this.readShardDecoded(shard)) all.push(item);
      }
      if (shards.length > 1) all.sort((a, b) => compareSequence(a.sequence, b.sequence));
      for (const item of all) yield item.record;
      return;
    }
    for (const item of await this.readStored(shards)) yield item.record;
  }

  /**
   * The shard's records from its indexed checkpoint on — the file read from that byte offset,
   * nothing before it. Undefined when there is no index or it does not land on that checkpoint
   * (the caller reads the whole shard instead, which is always correct).
   */
  private async readFromCheckpoint(shard: string): Promise<StoredAgentRecord[] | undefined> {
    const index = await this.getState(checkpointOffsetKey(shard));
    if (!isCheckpointOffset(index)) return undefined;
    const filePath = join(this.sessionDir, AGENTS_DIR, shard, LOG_FILE);
    const raw = await readFileFrom(filePath, index.offset);
    if (raw === undefined) return undefined;
    const version = await this.version();
    const out: StoredAgentRecord[] = [];
    try {
      for (const stored of parseLogLines(raw, filePath)) {
        if (out.length === 0 && stored.sequence !== index.sequence) return undefined;
        const migrated = migrateRecord(stored.record, version);
        if (migrated === null) continue;
        out.push({ sequence: stored.sequence, record: await rehydrateRecord(migrated, this.blobStore) });
      }
    } catch {
      // The offset no longer lands on a line boundary (the file was replaced underneath us).
      return undefined;
    }
    const head = out[0];
    return head !== undefined && head.sequence === index.sequence && isCheckpointRecord(head.record) ? out : undefined;
  }

  async readRecordPage(options: ReadRecordPageOptions): Promise<RecordPage> {
    const shards = options.address !== undefined ? [shardName(options.address)] : await this.conversationShards();
    assertPageLimit(options.limit);
    const cursor = options.after === undefined ? undefined : parseSequence(options.after);
    const desc = options.order === "desc";
    const version = await this.version();
    // Each shard is ordered in the shared sequence space. Its first limit+1 eligible
    // records suffice for the global page. Only the final page needs blob reads.
    const candidates: StoredAgentRecord[] = [];
    for (const shard of shards) {
      const file = join(this.sessionDir, AGENTS_DIR, shard, LOG_FILE);
      let count = 0;
      for await (const { sequence, record } of readLogWindow(file, desc, cursor)) {
        const migrated = migrateRecord(record, version);
        if (!migrated) continue;
        candidates.push({ sequence, record: migrated });
        if (++count > options.limit) break;
      }
    }
    if (shards.length > 1) candidates.sort((a, b) => compareSequence(a.sequence, b.sequence));
    else if (desc) candidates.reverse();
    const page = pageRecords(candidates, options);
    const data: StoredAgentRecord[] = [];
    for (const { sequence, record } of page.data) {
      data.push({ sequence, record: await rehydrateRecord(record, this.blobStore) });
    }
    return { ...page, data };
  }

  async putState(key: StateKey, value: unknown): Promise<void> {
    return this.putSessionSettings({ [key]: value });
  }

  async putSessionSettings(values: Readonly<Record<string, unknown>>): Promise<void> {
    // Serialize the read-modify-write on state.json so concurrent writes to different keys
    // (e.g. the wire-version stamp and the subagent registry) don't clobber each other.
    await this.withStateLock(async marker => {
      // A read snapshot can predate a rename or delete through a different handle.
      // A writer always starts from the latest state under the directory lock.
      const state = await this.loadState();
      await this.writeState({ ...state, ...values }, Object.keys(values), marker);
    });
  }

  async getState(key: StateKey): Promise<unknown | null> {
    const state = await this.readState();
    const value = Object.hasOwn(state, key) ? state[key] ?? null : null;
    return this.snapshot && typeof value === "object" ? structuredClone(value) : value;
  }

  async deleteState(key: StateKey): Promise<void> {
    await this.withStateLock(async marker => {
      const state = await this.loadState();
      if (!(key in state)) return;
      const next = { ...state };
      delete next[key];
      await this.writeState(next, [key], marker);
    });
  }

  async listStateKeys(): Promise<readonly StateKey[]> {
    return Object.keys(await this.readState());
  }

  /** @internal Reserve the id and publish the initial state under the same lock.
   * A fork installs its own identity in the first visible state.json. */
  async initialize(meta: unknown, prepare?: () => Promise<void>, source?: DiskSessionStore): Promise<void> {
    await this.withStateLock(async marker => {
      await prepare?.();
      if (source) {
        const file = join(source.sessionDir, STATE_FILE);
        await cp(source.sessionDir, this.sessionDir, {
          recursive: true, filter: path => path !== file && !path.startsWith(file + ".tmp."),
        });
      }
      const state = source ? await source.loadState() : {};
      await this.writeState({ ...state, meta }, ["meta"], marker);
    });
  }

  /** @internal Serialize catalog edits with the current session's own KV writes. */
  async updateMeta(update: (previous: unknown) => unknown): Promise<void> {
    await this.withStateLock(async marker => {
      const state = await this.loadState();
      await this.writeState({ ...state, meta: update(state.meta) }, ["meta"], marker);
    });
  }

  private async withStateLock(fn: (marker?: string) => Promise<void>): Promise<void> {
    // Repository rename/delete can use another handle for an already open session.
    const writes = DiskSessionStore.stateWrites;
    const write = () => withSessionWrite(this.sessionDir, fn);
    const run = (writes.get(this.sessionDir) ?? Promise.resolve()).then(write, write);
    writes.set(this.sessionDir, run);
    try { return await run; }
    finally { if (writes.get(this.sessionDir) === run) writes.delete(this.sessionDir); }
  }

  /** Force shard logs and state to disk. */
  async flush(): Promise<void> {
    await Promise.all([this.logWrite, DiskSessionStore.stateWrites.get(this.sessionDir)]);
    for (const shard of await this.listShards()) {
      await fsyncFile(join(this.sessionDir, AGENTS_DIR, shard, LOG_FILE));
    }
    await fsyncFile(join(this.sessionDir, STATE_FILE));
  }

  async close(): Promise<void> {
    await this.flush();
  }

  /** Re-emit shard logs compactly: migrated to the current wire version, blob-offloaded, and
   *  free of any torn trailing line. Records dropped by migration are removed; each shard is
   *  kept opening with a `metadata` record. */
  async rewrite(address?: string): Promise<void> {
    await this.withLogLock(async () => {
      const shards = address !== undefined ? [shardName(address)] : await this.listShards();
      const fromVersion = await this.version();
      for (const shard of shards) await this.rewriteShard(shard, fromVersion);
      await this.stampVersion();
    });
  }

  // ── internals ──

  /** Read a shard's raw lines and bring each record up to the current wire version + rehydrate
   *  any offloaded blobs. Records dropped by a migration are skipped. */
  private async *readShardDecoded(shard: string): AsyncIterable<StoredAgentRecord> {
    const version = await this.version();
    for await (const stored of readRawLines(join(this.sessionDir, AGENTS_DIR, shard, LOG_FILE))) {
      const migrated = migrateRecord(stored.record, version);
      if (migrated !== null) {
        yield { sequence: stored.sequence, record: await rehydrateRecord(migrated, this.blobStore) };
      }
    }
  }

  private async readStored(shards: readonly string[]): Promise<StoredAgentRecord[]> {
    const all: StoredAgentRecord[] = [];
    for (const shard of shards) for await (const item of this.readShardDecoded(shard)) all.push(item);
    all.sort((a, b) => compareSequence(a.sequence, b.sequence));
    return all;
  }

  /** Ensure the shard's log opens with a `metadata` record. */
  private async ensureMetadata(address: string, dir: string): Promise<void> {
    for await (const _ of readLogWindow(join(dir, LOG_FILE), false)) return; // shard already has ≥1 line
    await this.appendStored(dir, metadataRecord(address));
  }

  /** The version this log was written at; an absent stamp defaults to 0. */
  private async version(): Promise<number> {
    if (this.versionCache !== undefined) return this.versionCache;
    const stored = await this.getState(WIRE_VERSION_KEY);
    this.versionCache = typeof stored === "number" ? stored : 0;
    return this.versionCache;
  }

  /** On the first write of the process, reconcile a stale log to the current version. */
  private async ensureCurrentVersion(): Promise<void> {
    if (this.upgraded) return;
    this.upgraded = true;
    const hasLog = (await this.listShards()).length > 0;
    if (!hasLog) {
      // Brand-new session: stamp current; nothing to migrate.
      await this.stampVersion();
      return;
    }
    const version = await this.version();
    if (version < WIRE_PROTOCOL_VERSION) {
      // Legacy/stale log: migrate every record and re-emit before appending current-shape ones,
      // so the log never mixes versions.
      for (const shard of await this.listShards()) await this.rewriteShard(shard, version);
      await this.stampVersion();
    }
  }

  private async stampVersion(): Promise<void> {
    await this.putState(WIRE_VERSION_KEY, WIRE_PROTOCOL_VERSION);
    this.versionCache = WIRE_PROTOCOL_VERSION;
  }

  private async rewriteShard(shard: string, fromVersion: number): Promise<void> {
    const dir = join(this.sessionDir, AGENTS_DIR, shard);
    const target = join(dir, LOG_FILE);
    const lines: StoredDiskRecord[] = [];
    for await (const stored of readRawLines(target)) {
      // Migrate to current, then offload (without rehydrating — existing blob refs pass through).
      const migrated = migrateRecord(stored.record, fromVersion);
      if (migrated === null) continue; // a migration may drop a record
      const offloaded = await offloadRecord(migrated, this.blobStore);
      lines.push({ sequence: stored.sequence, record: offloaded as Record<string, unknown> });
    }
    const withMeta = withLeadingMetadata(lines, shardAddress(shard));
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${target}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
    const encoded = withMeta.map((line) => `${JSON.stringify(line)}\n`);
    await writeFile(tmp, encoded.join(""), { encoding: "utf-8", mode: 0o600 });
    await rename(tmp, target);
    this.metadataChecked.add(shardAddress(shard));
    // The rewrite moved every line, so re-point the checkpoint index at the new byte offset.
    let offset = 0;
    let newest: CheckpointOffset | undefined;
    for (let i = 0; i < withMeta.length; i++) {
      if (isCheckpointRecord(withMeta[i]!.record as { type: string })) newest = { sequence: withMeta[i]!.sequence, offset };
      offset += Buffer.byteLength(encoded[i]!, "utf-8");
    }
    if (newest !== undefined) await this.putState(checkpointOffsetKey(shard), newest);
    else await this.deleteState(checkpointOffsetKey(shard));
  }

  /** Every shard a read without an address covers: all of them but the audit shard. */
  private async conversationShards(): Promise<string[]> {
    const audit = shardName(AUDIT_ADDRESS);
    return (await this.listShards()).filter((shard) => shard !== audit);
  }

  private async listShards(): Promise<string[]> {
    try {
      const dirents = await readdir(join(this.sessionDir, AGENTS_DIR), { withFileTypes: true });
      return dirents.filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      return [];
    }
  }

  private snapshot?: { state?: Promise<Record<string, unknown>> };

  beginStateSnapshot(): () => void {
    const scope = this.snapshot = {};
    return () => { if (this.snapshot === scope) this.snapshot = undefined; };
  }

  private readState(): Promise<Record<string, unknown>> {
    if (!this.snapshot) return this.loadState();
    return this.snapshot.state ??= this.loadState();
  }

  private async loadState(): Promise<Record<string, unknown>> {
    const path = join(this.sessionDir, STATE_FILE);
    let raw: string;
    try { raw = await readFile(path, "utf-8"); }
    catch (error) {
      // Only a standalone store starts with no file. An indexed session always has metadata.
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && !this.indexState) return {};
      throw error;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
      throw new TypeError("expected a state object");
    } catch (cause) {
      throw new Error("Invalid session state in " + path, { cause });
    }
  }

  private async writeState(state: Record<string, unknown>, keys: string[], marker?: string): Promise<void> {
    const indexed = keys.some(key => key === "meta" || key === "interrupt" || key === SESSION_USAGE_KEY);
    const finish = indexed ? await beginCatalogUpdate(this.sessionDir, marker) : undefined;
    await mkdir(this.sessionDir, { recursive: true, mode: 0o700 });
    const target = join(this.sessionDir, STATE_FILE);
    const tmp = `${target}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
    try {
      await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
      await rename(tmp, target);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
    if (this.snapshot) this.snapshot.state = undefined;
    if (indexed && this.indexState) {
      await this.indexState(state);
      await finish?.();
    }
  }

  private async withLogLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.logWrite.then(fn, fn);
    this.logWrite = run.then(() => undefined, () => undefined);
    return run;
  }

  private async appendStored(dir: string, record: Record<string, unknown>): Promise<string> {
    const sequence = String(await this.nextSequence());
    try {
      await appendFile(join(dir, LOG_FILE), `${JSON.stringify({ sequence, record } satisfies StoredDiskRecord)}\n`, "utf-8");
    } catch (error) {
      // A short write can leave a torn tail even if this handle stays open.
      this.metadataChecked.clear();
      throw error;
    }
    return sequence;
  }

  // The counter lives only in memory: every log line embeds its sequence, so the last
  // allocated value is recoverable from the shard tails (allocation is globally monotonic,
  // hence each shard's final line is its max, and rewrites never renumber).
  private async nextSequence(): Promise<bigint> {
    if (this.lastSequence === undefined) {
      let last = 0n;
      for (const shard of await this.listShards()) {
        for await (const tail of readLogWindow(join(this.sessionDir, AGENTS_DIR, shard, LOG_FILE), true)) {
          if (BigInt(tail.sequence) > last) last = BigInt(tail.sequence);
          break;
        }
      }
      this.lastSequence = last;
    }
    this.lastSequence += 1n;
    return this.lastSequence;
  }
}

/** The leading `metadata` record stamped at the head of a shard's log. */
function metadataRecord(address: string): AgentRecord {
  return { type: "metadata", protocol_version: WIRE_PROTOCOL_VERSION, created_at: Date.now(), time: Date.now(), address };
}

/** Keep an existing leading metadata record and correct its informational address in place. */
function withLeadingMetadata(lines: readonly StoredDiskRecord[], address: string): StoredDiskRecord[] {
  const first = lines[0];
  if (first !== undefined) {
    try {
      if (first.record["type"] === "metadata") {
        return first.record["address"] === address
          ? [...lines]
          : [{ sequence: first.sequence, record: { ...first.record, address } }, ...lines.slice(1)];
      }
    } catch {
      /* malformed records are handled by the reader before rewrite */
    }
  }
  return [...lines];
}

function shardName(address: string | undefined): string {
  const addr = address ?? DEFAULT_ADDRESS;
  const safe = addr.replaceAll(/[^a-zA-Z0-9_-]+/g, "_").replaceAll(/^_+|_+$/g, "");
  if (safe.length === 0) return DEFAULT_ADDRESS;
  // Guard against collisions after sanitization by suffixing a short hash when the address
  // contained stripped characters (so "a/b" and "a_b" don't share a shard).
  if (safe === addr) return safe;
  const hash = createHash("sha256").update(addr).digest("hex").slice(0, 6);
  return `${safe}_${hash}`;
}

/** Best-effort inverse of `shardName` for metadata stamping. Sanitized shards keep their name
 *  (address == shard); hash-suffixed shards can't be inverted, so the metadata `address` field is
 *  approximate — it is informational only (reduceHistory never reads it). */
function shardAddress(shard: string): string {
  return shard;
}

/** Where a shard's newest checkpoint line starts in its log file. */
interface CheckpointOffset {
  readonly sequence: string;
  readonly offset: number;
}

function checkpointOffsetKey(shard: string): StateKey {
  return `checkpoint-offset:${shard}`;
}

function isCheckpointOffset(value: unknown): value is CheckpointOffset {
  if (typeof value !== "object" || value === null) return false;
  const { sequence, offset } = value as Record<string, unknown>;
  return typeof sequence === "string" && /^[1-9]\d*$/.test(sequence) && typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0;
}

async function fileSize(filePath: string): Promise<number> {
  try {
    return (await stat(filePath)).size;
  } catch {
    return 0;
  }
}

/** The file's contents from byte `offset` to its end, or undefined when it is shorter than that. */
async function readFileFrom(filePath: string, offset: number): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(filePath, "r");
  } catch {
    return undefined;
  }
  try {
    const { size } = await handle.stat();
    if (offset > size) return undefined;
    const buffer = Buffer.alloc(size - offset);
    let read = 0;
    while (read < buffer.length) {
      const { bytesRead } = await handle.read(buffer, read, buffer.length - read, offset + read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    return buffer.subarray(0, read).toString("utf-8");
  } finally {
    await handle.close();
  }
}

/** Yield each well-formed JSON record of a log file (a torn trailing line is tolerated). */
async function* readRawLines(filePath: string): AsyncIterable<StoredDiskRecord> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf-8");
  } catch {
    return;
  }
  yield* parseLogLines(raw, filePath);
}

async function fsyncFile(filePath: string): Promise<void> {
  let handle;
  try {
    handle = await open(filePath, "r+");
  } catch {
    return; // file doesn't exist yet — nothing to sync
  }
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
