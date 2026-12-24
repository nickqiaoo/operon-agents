/**
 * The work table in process memory: correct for one process, and shaped exactly like the
 * Postgres one so a single-node deployment rehearses the multi-node behaviour — a claim finds
 * what `append` woke, a lapsed lease is taken over, a stale holder's writes are refused.
 *
 * Not a substitute across processes: two processes each get their own table.
 */
import { duePage, MemoryTasks } from "./tasks.ts";
import type { ManagedEventResource, ManagedInputResource } from "../protocol/types.ts";
import { checkDelivery } from "./inbox.ts";
import type { InboxEntry, InboxQuery } from "./inbox.ts";
import { initialReport } from "./reports.ts";
import type { ReportState } from "./reports.ts";
import { admissionEffect, isControl, isDisposable, isControlEvent, isExternalDelivery } from "./internal-events.ts";
import type { InputOutcome, SessionRefreshes } from "./work.ts";
import { ManagedConflictError } from "./errors.ts";
import { workStatus, isStatusEvent, outputState, WorkLeaseLostError } from "./work.ts";
import type { ExecutionState, EventPage, EventPageOptions, SessionAdmission, SessionWork, WorkLease } from "./work.ts";

const DEFAULT_TTL_MS = 30_000;

interface EventRow<E extends ManagedEventResource = ManagedEventResource> {
  readonly delivery?: InboxEntry["delivery"];
  readonly sequence: number;
  event: E;
  processedAfter?: number;
  /** Present on inputs only. */
  readonly acceptedAt?: number;
}

interface Row {
  /** Exclusive upper bound in this session's dense event array. */
  settledCount?: number;
  state: ExecutionState;
  cursor?: string;
  refreshAt?: number | null;
  refreshOrigin?: number;
  retryAt?: number;
  failures?: number;
  woken: boolean;
  stopped?: boolean;
  report?: ReportState;
  reportDue?: number;
  fence: number;
  holder?: { readonly controller: AbortController; readonly fence: number; until: number };
  readonly events: EventRow[];
  readonly ids: Map<string, EventRow>;
  readonly pending: Map<string, EventRow<InboxEntry["event"]>>;
}

export interface MemorySessionWorkOptions {
  readonly ttlMs?: number;
}

export class MemorySessionWork implements SessionWork {
  readonly tasks: MemoryTasks = new MemoryTasks((id, fence) => this.held(id, fence), this);
  private readonly ttlMs: number;
  private readonly rows = new Map<string, Row>();
  private sequence = 0;

  constructor(options: MemorySessionWorkOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  }

  async register(id: string, reportTo?: string) {
    if (!this.rows.has(id)) this.row(id).report = reportTo ? initialReport(reportTo) : undefined;
  }

  async requestArchive(id: string) {
    const row = this.row(id);
    row.state = "terminated";
    row.woken = true;
    row.reportDue = undefined;
  }

  async reportState(id: string) { return structuredClone(this.rows.get(id)?.report); }

  async reportRecords(id: string, through: string) {
    return (this.rows.get(id)?.events ?? []).filter(row => row.sequence > Number(through) ||
      (row.processedAfter ?? -1) >= Number(through) || row.acceptedAt !== undefined && row.event.processed_at === null)
      .map(row => ({ sequence: String(row.sequence), event: structuredClone(row.event),
        processedAfter: row.processedAfter === undefined ? undefined : String(row.processedAfter) }));
  }

  async saveReport(id: string, fence: number, state: ReportState) {
    const row = this.held(id, fence);
    if (row.state === "terminated" || row.reportDue !== undefined) return false;
    row.report = structuredClone(state);
    row.reportDue = 0;
    return true;
  }

  async pendingReports() {
    return duePage(this.rows, Date.now(), ([, row]) => row.reportDue).map(([, row]) => structuredClone(row.report!));
  }

  async finishReport(id: string, reportId: string, deferUntil?: number) {
    const row = this.rows.get(id);
    if (row?.report?.latest?.id === reportId && row.reportDue !== undefined) row.reportDue = deferUntil;
  }

  private readonly restoring = new Map<string, Promise<Row | undefined>>();

  /** A disk catalog can outlive an in-memory queue. Recheck only on the first
   * input, sharing that check across concurrent sends. Purge revokes it. */
  private async restore(id: string, exists: () => Promise<boolean>) {
    const active = this.restoring.get(id);
    if (active) return active;
    const check: Promise<Row | undefined> = exists().then(ok =>
      ok && this.restoring.get(id) === check ? this.row(id) : undefined);
    this.restoring.set(id, check);
    try { return await check; }
    finally { if (this.restoring.get(id) === check) this.restoring.delete(id); }
  }

  async append(sessionId: string, entries: readonly InboxEntry[], admission?: SessionAdmission): Promise<void> {
    let row = admission ? this.rows.get(sessionId) : this.row(sessionId);
    if (!row && typeof admission === "function") row = await this.restore(sessionId, admission);
    if (!row || row !== this.rows.get(sessionId) || row.state === "terminated") {
      if (isDisposable(entries)) return;
      throw new ManagedConflictError("Session is archived");
    }
    const first = entries[0];
    if (first?.delivery && row.ids.has(first.event.id)) {
      checkDelivery(first.delivery, row.ids.get(first.event.id)?.delivery);
      return;
    }
    const ids = new Set<string>();
    for (const { event } of entries) {
      if (row.ids.has(event.id) || ids.has(event.id)) {
        if (isExternalDelivery(entries)) return;
        throw new ManagedConflictError("Duplicate input event");
      }
      ids.add(event.id);
    }
    const effect = admissionEffect(entries);
    if (first?.capacity !== undefined) {
      const unread = [...row.pending.values()].filter(({ event }) => event.type === "external.message" && event.source === "peer");
      if (unread.length + effect.peers > first.capacity) throw new ManagedConflictError("mailbox_full");
    }
    row.stopped = effect.stopped ?? row.stopped;
    for (const entry of structuredClone(entries)) {
      const event = { ...entry, event: { ...entry.event, disposition: "pending" as const }, sequence: ++this.sequence };
      row.ids.set(entry.event.id, event);
      row.events.push(event);
      row.pending.set(entry.event.id, event);
    }
    if (effect.wake === "never" || effect.wake === "unlessStopped" && row.stopped) return;
    row.woken = true;
    if (row.state === "idle" || row.state === "failed" || row.state === "waiting_input" && isControl(entries)) row.state = "queued";
  }

  async wake(sessionId: string): Promise<void> {
    this.row(sessionId).woken = true;
  }

  async pending(sessionId: string, query?: InboxQuery): Promise<readonly InboxEntry[]> {
    const session = this.rows.get(sessionId);
    const pending = session?.pending;
    if (!pending?.size) return [];
    const rows: EventRow<ManagedInputResource>[] = [];
    const latest = query?.kind === "interrupt";
    const after = Number(query?.after ?? 0);
    for (const row of pending.values()) {
      if (row.acceptedAt === undefined || row.sequence <= after) continue;
      if (latest && row.event.type !== "user.interrupt") continue;
      if (query?.kind === "control" && !isControlEvent(row.event)) continue;
      if (query?.kind === "ready" || query?.kind === "steer") {
        const { event } = row;
        if (session?.stopped && !isControlEvent(event) && event.type !== "external.wake") continue;
        if (query.kind === "steer" && "mode" in event && event.mode === "follow_up") continue;
        if (event.id.startsWith("silent_") && !session!.events.some(next => next.sequence > row.sequence &&
            (next.event.type === "user.message" || next.event.type === "external.message" &&
              !isControlEvent(next.event) && !next.event.id.startsWith("silent_")))) continue;
      }
      rows.push(row);
      if (!latest && rows.length === query?.limit) break;
      if (latest && rows.length > query.limit) rows.shift();
    }
    if (latest) rows.reverse();
    return rows.map(row => ({ event: structuredClone(row.event), acceptedAt: row.acceptedAt!,
      ...(query && { sequence: String(row.sequence) }) }));
  }

  async settleInputs(sessionId: string, ids: readonly string[], outcome: InputOutcome, fence: number): Promise<void> {
    const row = this.held(sessionId, fence);
    const now = new Date().toISOString();
    for (const id of ids) {
      const pending = row.pending.get(id);
      if (!pending) continue;
      pending.event = { ...pending.event, processed_at: now, disposition: outcome };
      pending.processedAfter = row.events.at(-1)!.sequence;
      row.pending.delete(id);
    }
  }

  async processedInput(id: string, eventId: string) {
    const input = this.rows.get(id)?.ids.get(eventId);
    if (input?.processedAfter === undefined) return;
    return { event: structuredClone(input.event), after: String(input.processedAfter) };
  }

  async recordOutput(sessionId: string, events: readonly ManagedEventResource[], fence: number, cursor?: string): Promise<void> {
    const row = this.held(sessionId, fence);
    for (const event of structuredClone(events)) {
      if (row.ids.has(event.id)) continue;
      if (row.state !== "terminated") row.state = outputState(event) ?? row.state;
      const saved = { sequence: ++this.sequence, event: { ...event, processed_at: new Date().toISOString() } };
      row.ids.set(event.id, saved);
      row.events.push(saved);
    }
    if (cursor !== undefined) row.cursor = cursor;
  }

  async listEvents(sessionId: string, options: EventPageOptions): Promise<EventPage> {
    const descending = options.order === "desc";
    const after = options.page === undefined ? undefined : Number(options.page);
    const row = this.rows.get(sessionId);
    const events = row?.events ?? [];
    const end = options.settledOnly ? row?.settledCount ?? 0 : events.length;
    // Sequences are ordered but sparse across sessions. Seek the cursor and copy one page.
    let lo = 0, hi = end;
    if (after !== undefined) {
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        const seq = events[mid]!.sequence;
        if (seq < after || (!descending && seq === after)) lo = mid + 1;
        else hi = mid;
      }
    }
    const page = descending ? events.slice(Math.max(0, hi - options.limit), hi).reverse()
      : events.slice(lo, Math.min(end, lo + options.limit));
    const more = descending ? hi > page.length : lo + page.length < end;
    return {
      data: structuredClone(page.map((row) => row.event)),
      ...(more && page.length ? { next: String(page.at(-1)!.sequence) } : {}),
    };
  }

  async latestStatus(sessionId: string): Promise<ManagedEventResource | undefined> {
    const events = this.rows.get(sessionId)?.events ?? [];
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const row = events[index]!;
      if (row.acceptedAt === undefined && isStatusEvent(row.event)) return structuredClone(row.event);
    }
    return undefined;
  }

  async statuses(ids: readonly string[]) {
    const statuses = new Map<string, ReturnType<typeof workStatus>>();
    for (const id of ids) {
      const row = this.rows.get(id);
      if (!row) continue;
      statuses.set(id, workStatus(row.state, (row.holder?.until ?? 0) > Date.now()));
    }
    return statuses;
  }

  async purge(sessionId: string): Promise<void> {
    this.restoring.delete(sessionId);
    this.rows.get(sessionId)?.holder?.controller.abort();
    this.rows.delete(sessionId);
  }

  readonly refreshes: SessionRefreshes = {
    schedule: async (id, at, fence) => {
      const row = this.held(id, fence);
      row.refreshAt = at;
      row.refreshOrigin = undefined;
    },
    defer: async (id, at, until) => {
      const row = this.rows.get(id);
      if (!row || row.holder || row.refreshAt == null || (row.refreshOrigin ?? row.refreshAt) !== at) return;
      row.refreshOrigin = at;
      row.refreshAt = Math.max(row.refreshAt, until);
    },
    due: async () => {
      return duePage(this.rows, Date.now(), ([, row]) => row.holder ? undefined : row.refreshAt ?? undefined)
        .map(([sessionId, row]) => ({ sessionId, at: row.refreshOrigin ?? row.refreshAt! }));
    },
  };

  async claim(): Promise<WorkLease | undefined> {
    const now = Date.now();
    for (const [sessionId, row] of this.rows) {
      const abandoned = row.holder !== undefined && row.holder.until <= now;
      const free = row.holder === undefined || abandoned;
      if (free && (row.woken || abandoned) && (row.retryAt ?? 0) <= now) return this.take(sessionId, row);
    }
    return undefined;
  }

  async acquire(sessionId: string): Promise<WorkLease | undefined> {
    const row = this.row(sessionId);
    if (row.holder !== undefined && row.holder.until > Date.now()) return undefined;
    return this.take(sessionId, row);
  }

  async peek(sessionId: string): Promise<boolean> {
    const holder = this.rows.get(sessionId)?.holder;
    return holder !== undefined && holder.until > Date.now();
  }

  private row(sessionId: string): Row {
    let row = this.rows.get(sessionId);
    if (row === undefined) {
      row = { state: "idle", woken: false, fence: 0, events: [], ids: new Map(), pending: new Map() };
      this.rows.set(sessionId, row);
    }
    return row;
  }

  private held(sessionId: string, fence: number): Row {
    const row = this.rows.get(sessionId);
    if (row?.holder === undefined || row.holder.fence !== fence || row.holder.until <= Date.now()) {
      throw new WorkLeaseLostError(sessionId);
    }
    return row;
  }

  private take(sessionId: string, row: Row): WorkLease {
    // A holder that let its TTL lapse is gone — same rule the durable table applies.
    const abandoned = row.holder !== undefined;
    // Its TTL was the backoff. Counting it here is what bounds work that kills every holder.
    if (abandoned) row.failures = (row.failures ?? 0) + 1;
    row.holder?.controller.abort();
    row.fence += 1;
    row.woken = false;
    const holder = { controller: new AbortController(), fence: row.fence, until: Date.now() + this.ttlMs };
    row.holder = holder;
    const mine = (): boolean => this.rows.get(sessionId) === row && row.holder === holder;
    return {
      sessionId,
      fence: holder.fence,
      state: row.state, stopped: row.stopped, report: structuredClone(row.report), pendingReport: row.reportDue !== undefined, cursor: row.cursor, abandoned, failures: row.failures ?? 0,
      retry: row.state === "retry_wait",
      assertCurrent: () => {
        if (!mine() || holder.until <= Date.now()) {
          holder.controller.abort();
          throw new WorkLeaseLostError(sessionId);
        }
      },
      terminate: async () => {
        this.held(sessionId, holder.fence);
        if (row.state === "terminated") return;
        if (!["idle", "failed", "waiting_input"].includes(row.state) || row.pending.size) {
          throw new ManagedConflictError("Session still executing");
        }
        row.state = "terminated";
        row.reportDue = undefined;
        row.refreshAt = null;
        row.refreshOrigin = undefined;
      },
      signal: holder.controller.signal,
      renew: async () => {
        if (!mine() || holder.until <= Date.now()) {
          holder.controller.abort();
          return false;
        }
        holder.until = Date.now() + this.ttlMs;
        return true;
      },
      clearWake: async () => {
        this.held(sessionId, holder.fence).woken = false;
      },
      reschedule: async reason => {
        if (mine() && holder.until > Date.now()) {
          if (row.state !== "terminated") row.state = "retry_wait";
          const failures = row.failures ?? 0;
          row.retryAt = reason === "failure" ? Date.now() + Math.min(60_000, 500 * 2 ** failures) : undefined;
          if (reason === "failure") row.failures = failures + 1;
          row.woken = true;
          row.holder = undefined;
        }
        holder.controller.abort();
      },
      settleOutput: async () => {
        this.held(sessionId, holder.fence).settledCount = row.events.length;
        row.failures = 0;
      },
      release: async state => {
        if (holder.controller.signal.aborted) return;
        holder.controller.abort();
        if (!mine() || holder.until <= Date.now()) throw new WorkLeaseLostError(sessionId);
        row.settledCount = row.events.length;
        if (state && row.state !== "terminated") {
          row.state = row.woken && (row.state === "queued" || state === "idle" || state === "failed") ? "queued" : state;
        }
        row.failures = 0;
        row.retryAt = undefined;
        row.holder = undefined;
      },
    };
  }
}
