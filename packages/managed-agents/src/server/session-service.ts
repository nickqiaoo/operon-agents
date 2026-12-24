/**
 * The managed API surface: session resources, and the events sent to and emitted by them.
 *
 * Nothing here touches the framework. A session is a managed record (`metadata`) plus its
 * managed event log (`work`); creating one writes the record, sending events writes the inbox,
 * and reading history reads the log. The runtime session behind it is created by the first
 * worker that claims it, opened by every later one, and never by this object.
 *
 * The practical consequence is that this object is stateless and horizontally scalable: any
 * replica serves any request for any session, it holds no reference to a worker, and it does
 * not know or care whether a worker runs in the same process. Work reaches a worker the same
 * way in every deployment: persisted here, pulled there.
 */
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { retireChild } from "./child-sessions.ts";
import { discardInbox } from "./inbox-reader.ts";
import type { SessionReport } from "./reports.ts";
import type {
  AgentRef,
  CreateManagedSessionRequest,
  EnvironmentRef,
  ListManagedSessionsOptions,
  ListManagedSessionsResponse,
  ListSessionEventsOptions,
  ListSessionEventsResponse,
  ManagedEventResource,
  ManagedExternalEvent,
  ManagedInputResource,
  MessageMode,
  ManagedPreviewableEventType,
  ManagedSessionResource,
  ManagedSessionStatus,
  SendManagedEventsRequest,
  ManagedStreamEvent,
  SendManagedEventsResponse,
  UpdateManagedSessionRequest,
} from "../protocol/types.ts";
import type { EventBroadcaster } from "./broadcast.ts";
import { ManagedConflictError, ManagedInvalidRequestError, ManagedSessionNotFoundError } from "./errors.ts";
import type { ManagedSessionMetadata, ManagedSessionStore, SessionCursor } from "./metadata.ts";
import {
  CreateSessionRequestSchema,
  ExternalEventSchema,
  SendEventsRequestSchema,
  UpdateSessionRequestSchema,
  parseRequest,
} from "./request-schemas.ts";
import { restoreWake, workStatus } from "./work.ts";
import type { SessionWork } from "./work.ts";

export interface SessionServiceOptions {
  /**
   * The managed event log and work table. Every accepted event goes through `work.append`,
   * which persists it and wakes the session in one step — so "accepted" means "a worker will
   * pull it", not "a worker was told". MUST be the table the workers claim from.
   */
  readonly work: SessionWork;
  /** The session records. MUST be the store the workers read them from. */
  readonly metadataStore: ManagedSessionStore;
  /** Pre-bind one owner. A multi-user API binds each authenticated request with `for()`. */
  readonly ownerKey?: string;
  /** Where workers publish live events. Required for `stream`; history works without it. */
  readonly broadcaster?: EventBroadcaster;
  /**
   * Refuse a session before it is recorded — an agent or environment id this deployment does not
   * have, a client that may not use it. Throw a `ManagedServerError` (e.g. `ManagedInvalidRequestError`)
   * to refuse with that status. A catalog check only: resolving an environment, booting anything
   * or opening the runtime belongs to the worker.
   */
  readonly validateCreate?: (request: CreateValidationContext) => void | Promise<void>;
}

export interface CreateValidationContext {
  readonly sessionId: string;
  readonly agent: AgentRef;
  readonly environment: EnvironmentRef;
  readonly ownerKey?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface StreamEventsOptions {
  /** Event types to preview on this connection (the stream's `event_deltas[]`). */
  readonly eventDeltas?: readonly ManagedPreviewableEventType[];
}

export class SessionService {
  private readonly work: SessionWork;
  private readonly metadata: ManagedSessionStore;
  private readonly ownerKey: string | undefined;
  private readonly broadcaster: EventBroadcaster | undefined;
  private readonly validateCreate: SessionServiceOptions["validateCreate"];

  constructor(options: SessionServiceOptions) {
    this.work = options.work;
    this.metadata = options.metadataStore;
    if (options.ownerKey !== undefined && (typeof options.ownerKey !== "string" || !options.ownerKey.trim())) {
      throw new ManagedInvalidRequestError("Missing ownerKey");
    }
    this.ownerKey = options.ownerKey;
    this.broadcaster = options.broadcaster;
    this.validateCreate = options.validateCreate;
  }

  /** This service as one owner sees it: every read and write is confined to their sessions.
   *  Stateless, so make one per request; views share the work table and broadcaster. */
  for(ownerKey: string): SessionService {
    if (typeof ownerKey !== "string" || !ownerKey.trim() || (this.ownerKey !== undefined && this.ownerKey !== ownerKey)) {
      throw new ManagedInvalidRequestError("Invalid session owner");
    }
    return new SessionService({
      ownerKey, work: this.work, metadataStore: this.metadata,
      broadcaster: this.broadcaster, validateCreate: this.validateCreate,
    });
  }

  /**
   * Register a session. Without `initial_events` this starts no work and provisions nothing;
   * with them, the messages are queued exactly as a later `sendEvents` would queue them.
   *
   * The agent and environment are recorded, not resolved — resolving them needs what a worker
   * holds, and doing it here would make creation depend on execution being available.
   */
  async create(request: CreateManagedSessionRequest, options: { reportTo?: string; operationId?: string } = {}): Promise<ManagedSessionResource> {
    const input = parseRequest(CreateSessionRequestSchema, request);
    const { reportTo, operationId } = options;
    if (reportTo !== undefined || operationId !== undefined) {
      if (!this.ownerKey) throw new ManagedInvalidRequestError("Host creation requires owner scope");
      if (operationId !== undefined && (!operationId.trim() || input.initial_events?.length)) {
        throw new ManagedInvalidRequestError("Idempotent creation requires a key and an empty session");
      }
      if (reportTo !== undefined && (await this.requireMetadata(reportTo)).archivedAt !== undefined)
        throw new ManagedConflictError("Report destination is archived");
    }
    const sessionId = "sesn_" + (operationId === undefined ? randomUUID().replaceAll("-", "") :
      createHash("sha256").update(JSON.stringify([this.ownerKey, operationId])).digest("hex").slice(0, 32));
    await this.validateCreate?.({
      sessionId,
      agent: input.agent,
      environment: { id: input.environment_id },
      ...(this.ownerKey !== undefined ? { ownerKey: this.ownerKey } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    });
    // Registration precedes visibility. Public writes can now update an existing
    // row atomically, even if deletion finished after their ownership check.
    if (reportTo !== undefined && !this.work.register) throw new ManagedInvalidRequestError("Work store lacks report registration");
    await this.work.register?.(sessionId, reportTo);
    if (operationId !== undefined && (await this.work.reportState(sessionId))?.to !== reportTo) {
      throw new ManagedConflictError("Creation key already bound to a different destination");
    }
    const now = Date.now();
    const metadata: ManagedSessionMetadata = {
      sessionId,
      agent: input.agent,
      environment: { id: input.environment_id },
      createdAt: now,
      updatedAt: now,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(this.ownerKey !== undefined ? { ownerKey: this.ownerKey } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    };
    const claimed = await this.metadata.create(metadata);
    if (!claimed && operationId !== undefined) {
      const prior = await this.retrieve(sessionId);
      if (prior.agent.id !== input.agent.id || prior.agent.version !== input.agent.version ||
          prior.environment_id !== input.environment_id) throw new ManagedConflictError("Creation key already in use");
      return prior;
    }
    if (!claimed) throw new ManagedConflictError(`session "${sessionId}" already exists`);
    if (input.initial_events !== undefined && input.initial_events.length > 0) {
      await this.accept(sessionId, input.initial_events);
    }
    return this.toResource(metadata, input.initial_events?.length ? "running" : "idle");
  }

  async retrieve(id: string): Promise<ManagedSessionResource> {
    const row = await this.requireMetadata(id);
    return this.toResource(row, row.archivedAt === undefined ? await this.status(id) : "terminated");
  }

  async list(options: ListManagedSessionsOptions = {}): Promise<ListManagedSessionsResponse> {
    const limit = options.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new ManagedInvalidRequestError("limit must be an integer between 1 and 1000");
    }
    const order = options.order ?? "desc";
    const page = await this.metadata.list({
      ownerKey: this.ownerKey, limit, order,
      cursor: options.page === undefined ? undefined : decodePage(options.page, order),
    });
    const ids = page.data.filter(m => m.archivedAt === undefined).map(m => m.sessionId);
    const statuses = await this.work.statuses(ids);
    return {
      data: page.data.map(m => this.toResource(m, statuses.get(m.sessionId) ?? "idle")),
      next_page: page.next ? encodePage(page.next, order) : null,
    };
  }

  async update(id: string, request: UpdateManagedSessionRequest): Promise<ManagedSessionResource> {
    const input = parseRequest(UpdateSessionRequestSchema, request);
    await this.metadata.update(id, input, { ownerKey: this.ownerKey });
    return this.retrieve(id);
  }

  /** Normal archive requires an idle session. Host teardown seals admission first and drains under the lease. */
  async archive(id: string, options?: { discardPending: true }): Promise<ManagedSessionResource> {
    const metadata = await this.requireMetadata(id);
    if (options?.discardPending) {
      await this.work.requestArchive(id);
      // Seal admission before waiting for the active worker. A dead lease
      // expires normally and a retry completes the same cleanup.
      for (;;) {
        const lease = await this.work.acquire(id);
        if (!lease) { await delay(25); continue; }
        try {
          await this.work.tasks?.cancelRoot(id, lease.fence);
          await discardInbox(this.work, lease);
          await this.work.refreshes?.schedule(id, null, lease.fence);
          await this.metadata.archive(id, { ownerKey: this.ownerKey });
          break;
        } finally { await lease.release(); }
      }
      await this.retireChildren(id);
      return this.retrieve(id);
    }
    if (metadata.archivedAt !== undefined) return this.toResource(metadata, "terminated");
    await this.seal(id, "archive");
    return this.retrieve(id);
  }

  /** Cancellation is asynchronous. Join live child leases and retire a queued or
   * paused child directly, including when no worker is available. */
  private async retireChildren(id: string): Promise<void> {
    const tasks = this.work.tasks;
    if (!tasks) return;
    for (const child of await tasks.childIds(id)) {
      for (;;) {
        const lease = await this.work.acquire(child);
        if (!lease) { await delay(25); continue; }
        try {
          const task = await tasks.active(child);
          if (task) await retireChild(this.work, task, lease);
          await discardInbox(this.work, lease);
          break;
        } finally { await lease.release(); }
      }
      await this.retireChildren(child);
    }
  }

  private async seal(id: string, action: "archive" | "delete"): Promise<void> {
    const status = await this.status(id);
    if (status === "running" || status === "rescheduling") {
      throw new ManagedConflictError(`session "${id}" is ${status} and must be idle before archiving or deleting`);
    }
    // Serialize against the worker, including the gap between claim and status_running.
    const lease = await this.work.acquire(id);
    if (!lease) throw new ManagedConflictError("Session still executing");
    try {
      if (lease.retry || lease.abandoned) {
        throw new ManagedConflictError("Session still executing");
      }
      // The work row is also the admission gate. A concurrent append either
      // wins this row first and blocks termination or sees a terminal session.
      await lease.terminate();
      await this.metadata.archive(id, { ownerKey: this.ownerKey });
      await this.work.refreshes?.schedule(id, null, lease.fence);
      await this.work.tasks?.cancelRoot(id, lease.fence);
      if (action === "delete") {
        // Reserve the wake while the lease still excludes workers. If this fails
        // the archived row is still visible and the owner can retry the delete.
        await this.work.wake(id);
        if (!await this.metadata.markDeleted(id, { ownerKey: this.ownerKey })) throw new ManagedSessionNotFoundError(id);
        lease.assertCurrent();
      } else if (lease.state === "terminated") {
        // A concurrent delete may have sealed the row after archive's initial read.
        await this.work.wake(id);
      }
    } catch (error) {
      // Acquiring clears a wake. Restore it for a concurrent send or unfinished cleanup.
      await restoreWake(this.work, lease);
      throw error;
    } finally { await lease.release(); }
  }

  /**
   * Delete a session: gone from the API at once, history included. A running session must be
   * interrupted and idle first.
   *
   * Keep the sealed row, its events and its tasks. A worker marks runtime sessions
   * deleted as well. Only the host decides whether to physically purge stored data.
   */
  async delete(id: string): Promise<void> {
    const metadata = await this.metadata.get(id, { ownerKey: this.ownerKey, includeDeleted: true });
    if (!metadata || (this.ownerKey !== undefined && metadata.ownerKey !== this.ownerKey)) throw new ManagedSessionNotFoundError(id);
    if (metadata.deletedAt === undefined) await this.seal(id, "delete");
  }

  /**
   * Accept events for a session. The write is awaited, so the response means the events survive
   * a crash — not that anything has acted on them yet. Each comes back with its id and
   * `processed_at: null`; the history shows it processed once a worker has dealt with it.
   */
  async sendEvents(
    id: string,
    request: SendManagedEventsRequest,
    idempotencyKey?: string,
  ): Promise<SendManagedEventsResponse> {
    const input = parseRequest(SendEventsRequestSchema, request);
    const metadata = await this.requireMetadata(id);
    if (metadata.archivedAt !== undefined) throw new ManagedConflictError(`session "${id}" is archived`);
    return this.accept(id, input.events, idempotencyKey);
  }

  /** Change host-side session bindings between opens. A concurrent send may enter
   * the inbox, but its worker cannot assemble the old toolset during the change. */
  async withIdleSession<T>(id: string, action: () => Promise<T>): Promise<T> {
    if (!this.ownerKey) throw new ManagedInvalidRequestError("Changing bindings requires owner scope");
    const { status } = await this.retrieve(id);
    if (status === "terminated") throw new ManagedConflictError("Session is archived");
    const lease = status === "idle" ? await this.work.acquire(id) : undefined;
    if (!lease) throw new ManagedConflictError("Session is busy. Try again later.");
    try {
      if (lease.state === "terminated") throw new ManagedConflictError("Session is archived");
      // A send between the status check and acquisition may have queued work.
      if (lease.abandoned || lease.retry || workStatus(lease.state ?? "idle", false) !== "idle") {
        await restoreWake(this.work, lease);
        throw new ManagedConflictError("Session is busy. Try again later.");
      }
      const result = await action();
      lease.assertCurrent();
      return result;
    } finally { await lease.release(); }
  }

  async latestReport(id: string): Promise<SessionReport | undefined> {
    await this.requireMetadata(id);
    return (await this.work.reportState(id))?.latest;
  }

  async delegate(id: string, input: { operationId: string; text: string; mode?: MessageMode }): Promise<{ messageId: string }> {
    if (!this.ownerKey || !input.operationId.trim()) throw new ManagedInvalidRequestError("Delegation requires owner scope and a key");
    if ((await this.requireMetadata(id)).archivedAt !== undefined) throw new ManagedConflictError("Session is archived");
    const from = (await this.work.reportState(id))?.to ?? "main";
    const messageId = "delegate_" + createHash("sha256").update(JSON.stringify([id, input.operationId])).digest("hex");
    const { events } = parseRequest(SendEventsRequestSchema, { events: [{
      type: "user.message", content: [{ type: "text", text: input.text }], mode: input.mode,
    }] });
    const delivery = { digest: createHash("sha256").update(JSON.stringify(events)).digest("hex"), count: 1 };
    await this.work.append(id, [{ acceptedAt: Date.now(), delivery, event: {
      ...events[0]!, delegation: { from }, id: messageId, processed_at: null,
    } }], this.admission(id));
    return { messageId };
  }

  /** Authenticated host integrations only. Scope the service before accepting producer input. */
  async deliverExternal(id: string, input: ManagedExternalEvent, options?: { capacity: number }): Promise<string> {
    if (!this.ownerKey) throw new ManagedInvalidRequestError("External events require owner scope");
    const metadata = await this.requireMetadata(id);
    if (metadata.archivedAt !== undefined) throw new ManagedConflictError("Session is archived");
    const delivery = parseRequest(ExternalEventSchema, input);
    if (Buffer.byteLength(JSON.stringify(delivery)) > 256 * 1024) {
      throw new ManagedInvalidRequestError("External event exceeds 256 KiB");
    }
    const key = [this.ownerKey, id, delivery.type, delivery.source, delivery.event_id];
    const eventId = "sevt_ext_" + createHash("sha256").update(JSON.stringify(key)).digest("hex");
    const event = { ...delivery, id: eventId, processed_at: null };
    if (options && (delivery.source !== "peer" || !Number.isSafeInteger(options.capacity) || options.capacity < 1)) {
      throw new ManagedInvalidRequestError("Invalid peer capacity");
    }
    await this.work.append(id, [{ event, acceptedAt: Date.now(), capacity: options?.capacity }], this.admission(id));
    return eventId;
  }

  /** Stop one background invocation. An agent resumed later has a different task ID. */
  async stopTask(id: string, taskId: string): Promise<boolean> {
    await this.requireMetadata(id);
    const store = this.work.tasks;
    const task = await store?.get(taskId);
    if (!store || task?.parentId !== id || !task.background || task.result) return false;
    await store.cancel(id, taskId);
    await this.work.wake(task.childId);
    return true;
  }

  /** Resolve the owning session while its child is running. */
  async taskRoot(id: string): Promise<string | undefined> {
    if (!this.ownerKey) throw new ManagedInvalidRequestError("Task lookup requires owner scope");
    const task = await this.work.tasks?.active(id);
    return task?.ownerKey === this.ownerKey ? task.rootId : undefined;
  }

  /** Owner-scoped subagent history. No internal session IDs, prompts or full result bodies. */
  async listTasks(id: string, options: { limit?: number; page?: string } = {}) {
    await this.requireMetadata(id);
    const limit = options.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new ManagedInvalidRequestError("Invalid task page size");
    const cursor = options.page ? decodePage(options.page, "desc") : undefined;
    const rows = await this.work.tasks?.page(id, limit + 1, cursor && { createdAt: cursor.createdAt, taskId: cursor.sessionId }) ?? [];
    const data = rows.slice(0, limit);
    const last = data.at(-1);
    return { data, next_page: last && rows.length > limit
      ? encodePage({ createdAt: last.createdAt, sessionId: last.taskId }, "desc") : null };
  }

  async listEvents(id: string, options: ListSessionEventsOptions = {}): Promise<ListSessionEventsResponse> {
    await this.requireMetadata(id);
    const limit = options.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new ManagedInvalidRequestError("limit must be an integer between 1 and 1000");
    }
    const order = options.order ?? "asc";
    let cursor: string | undefined;
    let input: ManagedEventResource | undefined;
    let settledOnly = false;
    if (options.page !== undefined) {
      const decoded = decodeEventPage(options.page);
      if (decoded.order !== order) throw new ManagedInvalidRequestError("page was issued for a different order");
      if ("input" in decoded) {
        const anchor = await this.work.processedInput(id, decoded.input);
        if (!anchor) return { data: [], next_page: null };
        input = anchor.event;
        if (input.type === "user.message" && (input.disposition === "discarded" || input.disposition === "failed")) {
          return { data: [input], next_page: null };
        }
        cursor = anchor.after;
        settledOnly = true;
      } else {
        cursor = decoded.sequence;
        settledOnly = decoded.result === true;
      }
    }
    const available = input ? limit - 1 : limit;
    const page = await this.work.listEvents(id, {
      limit: Math.max(1, available), order, settledOnly, ...(cursor !== undefined ? { page: cursor } : {}),
    });
    const next = available ? page.next : page.data.length ? cursor : undefined;
    return {
      data: input ? [input, ...page.data.slice(0, available)] : page.data,
      next_page: next === undefined ? null : encodeEventPage({ sequence: next, order, result: settledOnly }),
    };
  }

  /**
   * Follow a session's events from now on. Live-only, like Claude's stream: a client that needs
   * what came before reads `listEvents`, and one that reconnects fills the gap the same way.
   * The subscription is open when this resolves, so events sent after it are not missed.
   * Previews (`event_start` / `event_delta`) are delivered only for `eventDeltas`.
   */
  async stream(id: string, signal: AbortSignal, options: StreamEventsOptions = {}): Promise<AsyncIterable<ManagedStreamEvent>> {
    await this.requireMetadata(id);
    if (this.broadcaster === undefined) throw new Error("event streaming requires an EventBroadcaster");
    const queue = new EventQueue();
    if (signal.aborted) { queue.close(); return queue; }
    const gate = new PreviewGate(new Set(options.eventDeltas ?? []));
    const unsubscribe = this.broadcaster.subscribe(id, (event) => {
      if (gate.admit(event, queue.backlog)) queue.push(event);
    });
    let closed = false;
    const close = (): void => {
      if (closed) return;
      closed = true;
      unsubscribe();
      queue.close();
    };
    if (signal.aborted) close();
    else signal.addEventListener("abort", close, { once: true });
    return {
      [Symbol.asyncIterator]: () => {
        const inner = queue[Symbol.asyncIterator]();
        return {
          next: () => inner.next(),
          return: async () => {
            signal.removeEventListener("abort", close);
            close();
            return { done: true, value: undefined };
          },
        };
      },
    };
  }

  private admission(id: string) {
    if (this.work.distributed) return "existing" as const;
    return async () => {
      const row = await this.metadata.get(id, { ownerKey: this.ownerKey });
      return !!row && row.archivedAt === undefined;
    };
  }

  private async accept(id: string, events: SendManagedEventsRequest["events"], key?: string): Promise<SendManagedEventsResponse> {
    const acceptedAt = Date.now();
    // The validated schemas normalize key order. Keep the identity independent
    // of the body so even a changed first entry collides with the old batch.
    const delivery = key === undefined ? undefined : {
      digest: createHash("sha256").update(JSON.stringify(events)).digest("hex"), count: events.length,
    };
    const data: ManagedInputResource[] = events.map((event, index) => ({
      ...event,
      id: "sevt_" + (key === undefined ? randomUUID().replaceAll("-", "") :
        createHash("sha256").update(JSON.stringify([id, key, index])).digest("hex").slice(0, 32)),
      processed_at: null,
      disposition: "pending",
    }));
    await this.work.append(id, data.map((event, index) => ({
      event, acceptedAt, ...(index === 0 && delivery ? { delivery } : {}),
    })), this.admission(id));
    // Resolve this cursor at read time. A queued input may wait through any number
    // of unrelated outputs before it is actually part of the conversation.
    if (data.length === 1 && data[0]?.type === "user.message") {
      return { data, result_page: encodeEventPage({ input: data[0].id, order: "asc" }) };
    }
    return { data };
  }

  /** Uses the same indexed execution-state projection as list(). */
  private async status(id: string): Promise<ManagedSessionStatus> {
    return (await this.work.statuses([id])).get(id) ?? "idle";
  }

  private toResource(metadata: ManagedSessionMetadata, status: ManagedSessionStatus): ManagedSessionResource {
    return {
      type: "session",
      id: metadata.sessionId,
      title: metadata.title ?? null,
      agent: { type: "agent", id: metadata.agent.id, ...(metadata.agent.version !== undefined ? { version: metadata.agent.version } : {}) },
      environment_id: metadata.environment.id,
      status: metadata.archivedAt !== undefined ? "terminated" : status,
      metadata: metadata.metadata ?? {},
      created_at: new Date(metadata.createdAt).toISOString(),
      updated_at: new Date(metadata.updatedAt).toISOString(),
      archived_at: metadata.archivedAt === undefined ? null : new Date(metadata.archivedAt).toISOString(),
    };
  }

  private async requireMetadata(id: string): Promise<ManagedSessionMetadata> {
    const metadata = await this.metadata.get(id, { ownerKey: this.ownerKey });
    // Soft-deleted sessions are hidden, including their task and event endpoints.
    if (metadata === undefined || metadata.deletedAt !== undefined || (this.ownerKey !== undefined && metadata.ownerKey !== this.ownerKey)) throw new ManagedSessionNotFoundError(id);
    return metadata;
  }
}

function encodePage(cursor: SessionCursor, order: "asc" | "desc"): string {
  return Buffer.from(JSON.stringify({ v: 1, t: cursor.createdAt, id: cursor.sessionId, order }), "utf8").toString("base64url");
}

function decodePage(page: string, order: "asc" | "desc"): SessionCursor {
  try {
    const cursor = JSON.parse(Buffer.from(page, "base64url").toString("utf8"));
    if (cursor.v === 1 && cursor.order === order && Number.isSafeInteger(cursor.t)
      && typeof cursor.id === "string" && /^[A-Za-z0-9_-]+$/.test(cursor.id)) {
      return { sessionId: cursor.id, createdAt: cursor.t };
    }
  } catch { /* invalid cursor */ }
  throw new ManagedInvalidRequestError("invalid session page or sort order");
}

type EventCursor = { sequence: string; order: "asc" | "desc"; result?: boolean } | { input: string; order: "asc" };

function encodeEventPage(cursor: EventCursor): string {
  const position = "input" in cursor ? { input: cursor.input } : { s: cursor.sequence, ...(cursor.result && { result: true }) };
  return Buffer.from(JSON.stringify({ v: 1, ...position, o: cursor.order }), "utf8").toString("base64url");
}

function decodeEventPage(page: string): EventCursor {
  try {
    const parsed = JSON.parse(Buffer.from(page, "base64url").toString("utf8")) as Record<string, unknown>;
    if (parsed["v"] === 1 && parsed["o"] === "asc" && typeof parsed["input"] === "string" && /^sevt_[a-f0-9]{32}$/.test(parsed["input"])) {
      return { input: parsed["input"], order: "asc" };
    }
    if (parsed["v"] === 1 && typeof parsed["s"] === "string" && /^\d+$/.test(parsed["s"]) && (parsed["o"] === "asc" || parsed["o"] === "desc")) {
      return { sequence: parsed["s"], order: parsed["o"], result: parsed["result"] === true };
    }
  } catch {
    // Reported below.
  }
  throw new ManagedInvalidRequestError("invalid page cursor");
}

/**
 * A bounded async queue bridging a push callback to a `for await` loop.
 *
 * Bounded on purpose: a subscriber that cannot keep up must not turn an unbounded buffer into
 * memory growth. Overflow drops the OLDEST events — everything a worker publishes is also in
 * the history, so a client that fell behind recovers it from there.
 */
class EventQueue implements AsyncIterable<ManagedStreamEvent> {
  private readonly items: ManagedStreamEvent[] = [];
  private readonly waiters: Array<(result: IteratorResult<ManagedStreamEvent>) => void> = [];
  private closed = false;
  private readonly capacity: number;

  constructor(capacity = 1024) {
    this.capacity = capacity;
  }

  get backlog(): number {
    return this.items.length;
  }

  push(event: ManagedStreamEvent): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      waiter({ value: event, done: false });
      return;
    }
    if (this.items.length >= this.capacity) this.items.shift();
    this.items.push(event);
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined as never, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<ManagedStreamEvent> {
    return {
      next: (): Promise<IteratorResult<ManagedStreamEvent>> => {
        const item = this.items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

/** Past this many undelivered events, a connection sheds deltas rather than fall further behind. */
const PREVIEW_SHED_BACKLOG = 256;
/** Previews a connection tracks at once; a turn has one open at a time, so this is slack. */
const MAX_OPEN_PREVIEWS = 64;

/**
 * Which previews one connection gets, per Claude's live-preview contract:
 *  - only the types it asked for, and only previews it saw start — a connection opened while a
 *    message is being generated gets no deltas for that message;
 *  - best effort: behind by too much, it stops delivering an event's deltas for good, so what
 *    it did deliver is still a prefix of the message's text.
 */
class PreviewGate {
  private readonly wanted: ReadonlySet<ManagedPreviewableEventType>;
  private readonly open = new Set<string>();

  constructor(wanted: ReadonlySet<ManagedPreviewableEventType>) {
    this.wanted = wanted;
  }

  admit(event: ManagedStreamEvent, backlog: number): boolean {
    switch (event.type) {
      case "event_start":
        if (!this.wanted.has(event.event.type)) return false;
        this.open.add(event.event.id);
        if (this.open.size > MAX_OPEN_PREVIEWS) this.open.delete(this.open.values().next().value!);
        return true;
      case "event_delta":
        if (!this.open.has(event.event_id)) return false;
        if (backlog >= PREVIEW_SHED_BACKLOG) {
          this.open.delete(event.event_id);
          return false;
        }
        return true;
      case "session.status_idle":
        // The turn is over: a preview still open was discarded with its attempt.
        this.open.clear();
        return true;
      default:
        this.open.delete(event.id);
        return true;
    }
  }
}
