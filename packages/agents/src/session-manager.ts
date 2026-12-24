import { randomUUID } from "node:crypto";
import { assertSessionLease, leasedStore } from "operon-agents-core/internal";
import { HarnessClosedError, HarnessConfigError, SessionAlreadyLoadedError, SessionAlreadyLoadingError } from "./errors.ts";
import { withSessionBindings, type AssembleArgs, type OpenRequest, type SessionSource } from "./session-setup.ts";
import {
  readTranscriptPage, SessionClosedError, SessionRepositoryNotFoundError,
  type DeleteSessionOptions, type ListSessionsFilter, type SessionRepository,
  type SessionLease, type SessionHandle, type Logger, type SessionSummary, type TranscriptPageOptions,
} from "operon-agents-core";
import type {
  CreateSessionOptions, ForkSessionOptions, ResumeSessionOptions, SessionOpenedListener, SessionOpenInfo,
} from "./harness-options.ts";
import type { HarnessSession } from "./harness-session.ts";
import type { ExtensionSessionState } from "./extensions/types.ts";

type Options<T, UserId> = UserId extends string ? Omit<T, "userId"> : T;

interface SessionHost<C> {
  readonly signal: AbortSignal;
  readonly requireUserId?: boolean;
  readonly workDir?: string;
  repository(): Promise<SessionRepository>;
  logger(): Logger;
  assemble(args: AssembleArgs<C>): Promise<HarnessSession<C>>;
}

/** The single lifecycle shared by the host, user views and leased workers.
 * Assembly constructs a handle; only this registry can publish or retire it. */
export class SessionRegistry<C> {
  private readonly host: SessionHost<C>;
  private readonly live = new Map<string, HarnessSession<C>>();
  private readonly opening = new Map<string, {
    readonly userId?: string;
    readonly ready: Promise<HarnessSession<C>>;
    phase: "opening" | "committing" | "cancelled";
  }>();
  private readonly deleting = new Set<string>();
  private readonly listeners: SessionOpenedListener<C>[] = [];
  private readonly deleted = new Set<(id: string) => void | Promise<void>>();

  constructor(host: SessionHost<C>) { this.host = host; }

  repository(): Promise<SessionRepository> { return this.host.repository(); }

  /** Also includes closing handles, for host barriers and teardown. */
  get active(): ReadonlyMap<string, HarnessSession<C>> { return this.live; }

  get(id: string, userId?: string): HarnessSession<C> | undefined {
    const live = this.live.get(id);
    if (this.host.signal.aborted || !live || (userId !== undefined && live.userId !== userId)) return;
    if (!this.opening.has(id) && live.status.state !== "closed") return live;
  }

  async summary(id: string, userId?: string): Promise<SessionSummary | undefined> {
    const row = await (await this.repository()).get(id, userId === undefined ? {} : { userId });
    return userId === undefined || row?.userId === userId ? row : undefined;
  }

  /** Observe a session without loading it or postponing its idle unload. */
  async state(id: string): Promise<ExtensionSessionState | undefined> {
    const live = this.get(id);
    if (live) return { loaded: true, state: live.status.state };
    const row = await this.summary(id);
    return row && row.deletedAt === undefined ? { loaded: false, state: row.durableState } : undefined;
  }

  /** Older custom repositories can ignore optional filters. Check the returned identity too. */
  async checkUserAccess(id: string, userId?: string): Promise<void> {
    if (userId !== undefined && !await this.summary(id, userId)) throw new SessionRepositoryNotFoundError(id);
  }

  /** `source` is the session an extension created this one from: it lends its directory and its
   *  user ID, and — because the new session runs for the same party — its execution boundary: a
   *  source on an environment of its own means this one must be given one too. */
  create(opts: CreateSessionOptions<C>, source?: SessionSource): Promise<HarnessSession<C>> {
    return withSessionBindings(this.host, opts, request => this.createBound(opts, source, request));
  }

  private assertSessionUserId(userId: string | undefined): void {
    if (this.host.requireUserId && (typeof userId !== "string" || !userId.trim())) {
      throw new HarnessConfigError("This harness requires a non-empty userId for every session");
    }
  }

  private async createBound(opts: CreateSessionOptions<C>, source: SessionSource | undefined, request: OpenRequest<C>): Promise<HarnessSession<C>> {
    const userId = opts.userId ?? source?.userId;
    this.assertSessionUserId(userId);
    const id = opts.id ?? randomUUID();
    return this.trackOpen(id, userId, request, () => this.createRecord(id, userId, opts, request, source));
  }

  private async createRecord(id: string, userId: string | undefined, opts: CreateSessionOptions<C>,
    request: OpenRequest<C>, source?: SessionSource, lease?: SessionLease): Promise<HarnessSession<C>> {
    const workDir = opts.workDir ?? source?.workDir ?? this.host.workDir ?? process.cwd();
    const repository = await this.repository();
    if (lease) assertSessionLease(lease, id);
    const handle = await repository.create({ id, workDir, userId, title: opts.title, ...(lease && { lease }) });
    return this.assembleNew(repository, {
      operation: "create", id, workDir: handle.workDir, store: handle.store, request, source,
      userId, title: opts.title, lease,
    });
  }

  /** Writes under a lease go through its fence. */
  private assemble(args: AssembleArgs<C>): Promise<HarnessSession<C>> {
    const { lease } = args;
    if (lease === undefined) return this.host.assemble(args);
    assertSessionLease(lease, args.id);
    return this.host.assemble({ ...args, store: leasedStore(args.store, lease) });
  }

  /** Assemble on a record this open just made. If that fails, the record describes a session
   *  that never existed, so it goes too. */
  private async assembleNew(repository: SessionRepository, args: AssembleArgs<C>): Promise<HarnessSession<C>> {
    try {
      return await this.assemble(args);
    } catch (error) {
      const { id, lease, userId } = args;
      try {
        if (lease) assertSessionLease(lease, id);
        await repository.delete(id, { purge: true, ...(lease && { lease, userId }) });
      } catch (deleteError) {
        this.host.logger().log("warn", "removing the record of a session whose open failed also failed", { sessionId: id, error: String(deleteError) });
      }
      throw error;
    }
  }

  /**
   * Exclusive host open. Never reuse a live instance across leases. The first claim may
   * initialize storage, later claims with a persisted checkpoint must require a restore.
   */
  async openLeased(lease: SessionLease, options: Omit<CreateSessionOptions<C>, "id"> & { createIfMissing?: boolean }):
    Promise<{ session: HarnessSession<C>; restored: boolean }> {
    const { createIfMissing, ...opts } = options;
    const { sessionId: id } = lease;
    const { userId } = opts;
    let restored = true;
    const session = await withSessionBindings(this.host, opts, request => {
      this.assertSessionUserId(userId);
      return this.trackOpen(id, userId, request, async () => {
        const repository = await this.repository();
        assertSessionLease(lease, id);
        const handle = await repository.open(id, { userId, lease });
        if (handle) return this.restoreRecord(repository, handle, userId, request, lease);
        if (!createIfMissing) throw new SessionRepositoryNotFoundError(id);
        restored = false;
        return this.createRecord(id, userId, opts, request, undefined, lease);
      });
    });
    return { session, restored };
  }

  private async restoreRecord(repository: SessionRepository, handle: SessionHandle, userId: string | undefined,
    request: OpenRequest<C>, lease?: SessionLease): Promise<HarnessSession<C>> {
    const { id } = handle;
    const meta = handle.metadata ?? await repository.get(id, userId === undefined ? undefined : { userId });
    if (!meta || ((lease || userId !== undefined) && meta.userId !== userId)) throw new SessionRepositoryNotFoundError(id);
    this.assertSessionUserId(meta.userId);
    return this.assemble({
      operation: "restore", id, workDir: handle.workDir, store: handle.store, request,
      userId: meta.userId, title: meta.title, lease,
    });
  }

  /** Reserve the id before the first await. Close can cancel up to the commit
   * boundary in publish(), and joins the same promise through rollback. */
  private trackOpen(
    id: string, userId: string | undefined, request: OpenRequest<C>, open: () => Promise<HarnessSession<C>>,
  ): Promise<HarnessSession<C>> {
    if (this.deleting.has(id)) throw new SessionClosedError(id);
    if (this.opening.has(id)) throw new SessionAlreadyLoadingError(id);
    const leaving = this.live.get(id);
    if (leaving && leaving.status.state !== "closed") throw new SessionAlreadyLoadedError(id);
    const promise = Promise.resolve().then(async () => {
      try {
        if (leaving) await leaving.close();
        return await open();
      } catch (error) {
        // A repository can fail before assembly takes ownership of the bindings.
        // Keep the reservation until their idempotent release has completed.
        await request.release();
        throw error;
      } finally {
        this.opening.delete(id);
      }
    });
    this.opening.set(id, { ready: promise, userId, phase: "opening" });
    return promise;
  }

  resume(id: string, opts?: ResumeSessionOptions<C>, userId?: string): Promise<HarnessSession<C>> {
    const exclusive = opts?.replaceConfig !== undefined || opts?.bindings !== undefined;
    return withSessionBindings(this.host, opts, request => this.resumeBound(id, exclusive, request, userId), true);
  }

  private async resumeBound(id: string, hasOptions: boolean, request: OpenRequest<C>, userId?: string): Promise<HarnessSession<C>> {
    if (this.host.signal.aborted) throw new HarnessClosedError();
    const inflight = this.opening.get(id);
    if (this.deleting.has(id)) throw new SessionClosedError(id);
    if (inflight && userId !== undefined && inflight.userId !== userId) {
      // A foreign caller might have requested this cold id first. Its failed authorization
      // must neither occupy the id for its user nor expose its construction error.
      if (!await this.summary(id, userId)) throw new SessionRepositoryNotFoundError(id);
      if (inflight.userId !== undefined) {
        await inflight.ready.catch(() => undefined);
        return this.resumeBound(id, hasOptions, request, userId);
      }
    }
    if (inflight && hasOptions) throw new SessionAlreadyLoadingError(id);
    const loaded = inflight ? await inflight.ready : this.get(id);
    if (loaded !== undefined) {
      if (userId !== undefined && loaded.userId !== userId) throw new SessionRepositoryNotFoundError(id);
      if (hasOptions) throw new SessionAlreadyLoadedError(id);
      loaded.noteActivity();
      return loaded;
    }
    return this.trackOpen(id, userId, request, async () => {
      const repository = await this.repository();
      const filter = userId === undefined ? undefined : { userId };
      const handle = await repository.open(id, filter);
      if (!handle) throw new SessionRepositoryNotFoundError(id);
      return this.restoreRecord(repository, handle, userId, request);
    });
  }

  fork(sourceId: string, opts: ForkSessionOptions<C>, sourceUserId?: string): Promise<HarnessSession<C>> {
    return withSessionBindings(this.host, opts, request => this.forkBound(sourceId, opts, request, sourceUserId));
  }

  private async forkBound(sourceId: string, opts: ForkSessionOptions<C>, request: OpenRequest<C>, sourceUserId?: string): Promise<HarnessSession<C>> {
    const id = opts.id ?? randomUUID();
    return this.trackOpen(id, opts.userId, request, async () => {
      const repository = await this.repository();
      const origin = await repository.get(sourceId, { userId: sourceUserId });
      if (!origin || (sourceUserId !== undefined && origin.userId !== sourceUserId)) throw new SessionRepositoryNotFoundError(sourceId);
      const userId = opts.userId ?? origin.userId;
      this.assertSessionUserId(userId);
      const handle = await repository.fork(sourceId, { id, sourceUserId, userId: opts.userId, title: opts.title });
      return this.assembleNew(repository, {
        operation: "fork", id: handle.id, workDir: handle.workDir, store: handle.store, request,
        source: { id: sourceId, workDir: origin.workDir, userId: origin.userId, requires: [] },
        userId, title: opts.title ?? origin.title,
      });
    });
  }

  onOpened(listener: SessionOpenedListener<C>): () => void {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index >= 0) this.listeners.splice(index, 1);
    };
  }

  onDeleted(listener: (id: string) => void | Promise<void>): () => void {
    this.deleted.add(listener);
    return () => { this.deleted.delete(listener); };
  }

  async publish(
    built: HarnessSession<C>, info: SessionOpenInfo, onDispose: (dispose: () => void | Promise<void>) => void,
    commit: () => Promise<void>,
  ): Promise<void> {
    const { id } = built;
    const opening = this.opening.get(id);
    if (!opening) throw new SessionClosedError(id);
    const checkOpen = () => {
      if (opening.phase === "cancelled" || built.status.state === "closed") throw new SessionClosedError(id);
    };
    checkOpen();
    for (const listener of [...this.listeners]) {
      const dispose = await listener(built, info);
      if (typeof dispose === "function") onDispose(dispose);
      checkOpen();
    }
    // A manager close from this point waits for the commit. A listener
    // retaining the handle can still close it directly while storage awaits.
    opening.phase = "committing";
    await commit();
    checkOpen();
    this.live.set(id, built);
    built.noteActivity();
    // Shutdown joins pending opens and closes them with the birth gate still held.
    if (!this.host.signal.aborted) built.releaseBirthHold();
  }

  async retire(session: HarnessSession<C>, cleanup: () => Promise<void>): Promise<void> {
    if (this.live.get(session.id) !== session) return;
    try { await cleanup(); }
    finally {
      if (this.live.get(session.id) === session) this.live.delete(session.id);
    }
  }

  /** Release the instance, including an open in progress. History stays intact. */
  async close(id: string, userId?: string): Promise<void> {
    const pending = this.opening.get(id);
    if (pending) {
      if (userId === undefined || pending.userId === userId) {
        if (pending.phase === "opening") pending.phase = "cancelled";
        const built = await pending.ready.catch(() => undefined);
        await built?.close();
      } else {
        // A host open may not know its user ID until the repository lookup completes.
        await this.checkUserAccess(id, userId);
        const built = await pending.ready.catch(() => undefined);
        if (built?.userId === userId) await built.close();
      }
      return;
    }
    const live = this.live.get(id);
    if (userId !== undefined && live?.userId !== userId) {
      await this.checkUserAccess(id, userId);
      return;
    }
    await live?.close();
  }

  async delete(id: string, options: DeleteSessionOptions): Promise<void> {
    const { userId } = options;
    await this.checkUserAccess(id, userId);
    // No wake (including a cron fire) can recreate the live instance between close and delete.
    if (this.deleting.has(id)) throw new SessionClosedError(id);
    this.deleting.add(id);
    try {
      await this.close(id, userId);
      await (await this.repository()).delete(id, options);
      for (const listener of this.deleted) await listener(id);
    } finally { this.deleting.delete(id); }
  }

  /** Stop every active handle synchronously. A pending open owns its rollback
   * until it settles, so leave shared services available until that point. */
  async shutdown(): Promise<void> {
    const closing = [...this.live.values()].map(session => session.close());
    for (const { ready } of this.opening.values()) {
      closing.push(ready.then(session => session.close(), () => undefined));
    }
    for (const result of await Promise.allSettled(closing)) {
      if (result.status === "rejected") {
        this.host.logger().log("warn", "session close failed during harness shutdown", { error: String(result.reason) });
      }
    }
  }
}

/** A request's view over the same live instances. Acquiring a view holds no resources. */
export class SessionAccess<C = unknown, UserId extends string | undefined = string> {
  readonly #registry: SessionRegistry<C>;
  readonly #userId: UserId;
  constructor(registry: SessionRegistry<C>, userId: UserId) {
    this.#registry = registry;
    this.#userId = userId;
  }

  get userId(): UserId { return this.#userId; }

  /** Snapshot of the same fully open instances visible through get(). */
  get loaded(): ReadonlyMap<string, HarnessSession<C>> {
    const visible = new Map<string, HarnessSession<C>>();
    for (const id of this.#registry.active.keys()) {
      const session = this.get(id);
      if (session) visible.set(id, session);
    }
    return visible;
  }

  private bind<T>(options: T): T {
    return this.#userId === undefined ? options : { ...options, userId: this.#userId };
  }

  create(options?: Options<CreateSessionOptions<C>, UserId>): Promise<HarnessSession<C>>;
  create(options: CreateSessionOptions<C> = {}): Promise<HarnessSession<C>> {
    return this.#registry.create(this.bind(options));
  }

  /** Attach to a live session, join an open in progress, or restore from storage.
   * Supplying bindings or replaceConfig requires an unloaded instance. Empty options attach
   * too. Use replaceConfig only to replace the saved setup. */
  resume(id: string, options?: ResumeSessionOptions<C>): Promise<HarnessSession<C>> {
    return this.#registry.resume(id, options, this.#userId);
  }

  /** Copy history and saved configuration. Live dependencies are resolved again. */
  fork(id: string, options?: Options<ForkSessionOptions<C>, UserId>): Promise<HarnessSession<C>>;
  fork(id: string, options: ForkSessionOptions<C> = {}): Promise<HarnessSession<C>> {
    return this.#registry.fork(id, this.bind(options), this.#userId);
  }

  /** A lookup never brings a parked session back to life. */
  get(id: string): HarnessSession<C> | undefined {
    return this.#registry.get(id, this.#userId);
  }

  async list(filter: Options<ListSessionsFilter, UserId> = {} as Options<ListSessionsFilter, UserId>): Promise<readonly SessionSummary[]> {
    const rows = await (await this.#registry.repository()).list(this.bind(filter));
    return this.#userId === undefined ? rows : rows.filter(row => row.userId === this.#userId);
  }

  summary(id: string): Promise<SessionSummary | undefined> {
    return this.#registry.summary(id, this.#userId);
  }

  /** Read a durable transcript page without reopening the session. Flush a live
   * session first so its newest committed messages are visible. */
  async messages(id: string, options?: TranscriptPageOptions) {
    const live = this.get(id);
    if (live?.core.store !== undefined) {
      await live.core.flushEvents();
      return readTranscriptPage(live.core.store, options);
    }
    const handle = await (await this.#registry.repository()).open(id, this.bind({}));
    if (!handle) throw new SessionRepositoryNotFoundError(id);
    if (!handle.metadata) await this.#registry.checkUserAccess(id, this.#userId);
    else if (this.#userId !== undefined && handle.metadata.userId !== this.#userId) throw new SessionRepositoryNotFoundError(id);
    return readTranscriptPage(handle.store, options);
  }

  /** Wire a newly built session before its first run. Throw to roll back the
   * open, or return a cleanup callback. Attaching to a live instance skips this. */
  onOpened(listener: SessionOpenedListener<C>): () => void {
    return this.#registry.onOpened((session, info) => {
      if (this.#userId === undefined || session.userId === this.#userId) return listener(session, info);
    });
  }

  /** Release the instance, including an open in progress. History stays intact. */
  close(id: string): Promise<void> {
    return this.#registry.close(id, this.#userId);
  }

  /** Close and soft-delete. Only an explicit purge removes the stored record. */
  delete(id: string, options: Options<DeleteSessionOptions, UserId> = {} as Options<DeleteSessionOptions, UserId>): Promise<void> {
    return this.#registry.delete(id, this.bind(options));
  }

  async restore(id: string): Promise<void> {
    await this.#registry.checkUserAccess(id, this.#userId);
    await (await this.#registry.repository()).restore(id, this.bind({}));
  }

  async rename(id: string, title: string): Promise<void> {
    await this.#registry.checkUserAccess(id, this.#userId);
    await (await this.#registry.repository()).rename(id, title.trim(), this.bind({}));
  }
}

/** The unbound manager is for trusted host operations. Bind a verified user ID at request ingress. */
export class SessionManager<C = unknown> extends SessionAccess<C, undefined> {
  readonly #registry: SessionRegistry<C>;
  constructor(registry: SessionRegistry<C>) {
    super(registry, undefined);
    this.#registry = registry;
  }

  asUser(userId: string): SessionAccess<C> {
    if (typeof userId !== "string" || !userId.trim()) throw new TypeError("Missing session userId");
    return new SessionAccess(this.#registry, userId);
  }
}
