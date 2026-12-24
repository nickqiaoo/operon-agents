import type { ManagedEventResource } from "../protocol/types.ts";
import { checkDelivery } from "./inbox.ts";
import type { InboxEntry, InboxQuery } from "./inbox.ts";
import { CONTROL_EVENT_SQL, isExternalDelivery } from "./internal-events.ts";
import type { ReportState } from "./reports.ts";
import type { InputOutcome, SessionRefreshes } from "./work.ts";
import { identifier, isUniqueViolation, decodeJson } from "./sql.ts";
import type { SqlRow } from "./sql.ts";
import { SqlTasks } from "./tasks-sql.ts";
import { ManagedConflictError } from "./errors.ts";
import { workStatus, WorkLeaseLostError } from "./work.ts";
import type { ExecutionState, EventPage, EventPageOptions, SessionAdmission, WorkLease } from "./work.ts";

export interface WorkOptions {
  readonly ownerId: string;
  readonly table?: string;
  readonly eventsTable?: string;
  readonly ttlMs?: number;
}

export function eventTable(table: string, override?: string) {
  return identifier(override ?? (table === "managed_session_work" ? "managed_session_events" : table + "_events"));
}

export abstract class SqlWork {
  readonly distributed = true;
  private taskStore?: SqlTasks;
  get tasks() {
    return this.taskStore ??= new SqlTasks((sql, params) => this.read(sql, params), this.table, this.ownerId, this.now, this.events);
  }
  protected readonly table: string;
  protected readonly events: string;
  protected readonly ownerId: string;
  protected readonly ttlMs: number;
  protected abstract readonly now: string;
  protected abstract readonly messageMode: string;
  protected abstract readonly integerType: "BIGINT" | "UNSIGNED";
  protected abstract read(sql: string, params: unknown[]): Promise<SqlRow[]>;
  protected abstract renewLease(id: string, fence: number): Promise<boolean>;
  protected abstract changeLease(id: string, fence: number, fields: string, condition?: string): Promise<boolean>;

  protected constructor(options: WorkOptions) {
    this.table = identifier(options.table ?? "managed_session_work");
    this.events = eventTable(this.table, options.eventsTable);
    this.ownerId = options.ownerId;
    this.ttlMs = options.ttlMs ?? 30_000;
  }

  async requestArchive(id: string) {
    await this.read(`UPDATE ${this.table} SET execution_state = 'terminated', woken = TRUE,
      retry_at = NULL, report_pending = NULL, report_due = NULL WHERE session_id = ?`, [id]);
  }

  async reportState(id: string) {
    const [row] = await this.read(`SELECT report_state FROM ${this.table} WHERE session_id = ?`, [id]);
    return row?.report_state == null ? undefined : decodeJson<ReportState>(row.report_state);
  }

  async reportRecords(id: string, through: string) {
    // A stopped input can be accepted before the last report and consumed afterwards.
    const rows = await this.read(`SELECT sequence, event_id, event_type, payload, processed_at, processed_after, input_disposition
      FROM ${this.events} WHERE session_id = ? AND (sequence > ? OR processed_after >= ? OR (is_input AND processed_at IS NULL))
        AND event_type IN ('user.message','user.interrupt','agent.message','session.status_idle')
      ORDER BY sequence`, [id, through, through]);
    return rows.map(row => ({ sequence: String(row.sequence), event: resource(row),
      processedAfter: row.processed_after == null ? undefined : String(row.processed_after) }));
  }

  async saveReport(id: string, fence: number, state: ReportState) {
    const fields = "report_state = ?, report_pending = ?, report_due = 0";
    await this.read(`UPDATE ${this.table} SET ${fields}
      WHERE session_id = ? AND lease_owner = ? AND fence = ? AND lease_until > ${this.now}
        AND execution_state <> 'terminated' AND report_pending IS NULL`,
    [JSON.stringify(state), state.latest!.id, id, this.ownerId, fence]);
    return (await this.reportState(id))?.latest?.id === state.latest!.id;
  }

  async pendingReports() {
    const rows = await this.read(`SELECT report_state FROM ${this.table}
      WHERE report_due <= ${this.now} ORDER BY report_due LIMIT 32`, []);
    return rows.map(row => decodeJson<ReportState>(row.report_state));
  }

  async finishReport(id: string, reportId: string, deferUntil?: number) {
    await this.read(`UPDATE ${this.table} SET report_pending = ?, report_due = ?
      WHERE session_id = ? AND report_pending = ?`,
    [deferUntil === undefined ? null : reportId, deferUntil ?? null, id, reportId]);
  }

  protected abstract appendInputs(id: string, entries: readonly InboxEntry[], admission?: SessionAdmission): Promise<void>;

  async append(id: string, entries: readonly InboxEntry[], admission?: SessionAdmission): Promise<void> {
    try {
      await this.appendInputs(id, entries, admission);
    } catch (error) {
      // A duplicate must roll back the wake and state transition too. Verify the
      // original delivery only on a unique violation, never on a normal send.
      const first = entries[0];
      if (isUniqueViolation(error) && first && (first.delivery || isExternalDelivery(entries))) {
        const [saved] = await this.read(`SELECT request_digest, request_size FROM ${this.events}
          WHERE session_id = ? AND event_id = ? AND is_input`, [id, first.event.id]);
        if (saved) {
          if (first.delivery) checkDelivery(first.delivery, { digest: String(saved.request_digest), count: Number(saved.request_size) });
          return;
        }
      }
      throw error;
    }
  }

  async pending(id: string, query?: InboxQuery): Promise<readonly InboxEntry[]> {
    const args: unknown[] = [id];
    const control = query?.kind === "control";
    const latest = query?.kind === "interrupt";
    let filter = latest ? "AND event_type = 'user.interrupt'" : control ? `AND ${CONTROL_EVENT_SQL}` : "";
    if (query?.kind === "ready" || query?.kind === "steer") {
      // A later message unlocks silent reports even if a steer is consumed first. A polling
      // resident or a refresh cannot accidentally turn it into a model call.
      filter = `AND (${CONTROL_EVENT_SQL} OR event_type = 'external.wake' OR
        NOT (SELECT stopped FROM ${this.table} WHERE session_id = ?))
        AND (LEFT(event_id, 7) <> 'silent_' OR EXISTS (
          SELECT 1 FROM ${this.events} newer WHERE newer.session_id = ? AND newer.is_input
            AND newer.sequence > e.sequence
            AND newer.event_type IN ('user.message','external.message')
            AND LEFT(newer.event_id, 7) <> 'silent_' AND LEFT(newer.event_id, 4) <> 'ask_'))`;
      args.push(id, id);
      if (query.kind === "steer") filter += ` AND COALESCE(${this.messageMode}, 'steer') <> 'follow_up'`;
    }
    if (query?.after) args.push(query.after);
    if (query) args.push(query.limit);
    const rows = await this.read(`SELECT sequence, event_id, event_type, payload, accepted_at, input_disposition FROM ${this.events} e
      WHERE session_id = ? AND is_input AND processed_at IS NULL ${filter} ${query?.after ? "AND sequence > ?" : ""}
      ORDER BY sequence ${latest ? "DESC" : "ASC"} ${query ? "LIMIT ?" : ""}`, args);
    return rows.map(row => ({ event: resource(row) as InboxEntry["event"], acceptedAt: Number(row.accepted_at),
      ...(query && { sequence: String(row.sequence) }) }));
  }

  abstract settleInputs(id: string, ids: readonly string[], outcome: InputOutcome, fence: number): Promise<void>;

  async processedInput(id: string, eventId: string) {
    const [row] = await this.read(`SELECT event_id, event_type, payload, processed_at, processed_after, input_disposition
      FROM ${this.events} WHERE session_id = ? AND event_id = ? AND is_input`, [id, eventId]);
    if (row?.processed_after == null) return;
    return { event: resource(row), after: String(row.processed_after) };
  }

  async listEvents(id: string, options: EventPageOptions): Promise<EventPage> {
    const desc = options.order === "desc";
    const args: unknown[] = [id];
    let bound = "";
    if (options.page !== undefined) {
      bound = `AND sequence ${desc ? "<" : ">"} ?`;
      args.push(options.page);
    }
    if (options.settledOnly) {
      bound += ` AND sequence <= (SELECT settled_through FROM ${this.table} WHERE session_id = ?)`;
      args.push(id);
    }
    const rows = await this.read(`SELECT sequence, event_id, event_type, payload, processed_at, input_disposition FROM ${this.events}
      WHERE session_id = ? ${bound} ORDER BY sequence ${desc ? "DESC" : "ASC"} LIMIT ?`, [...args, options.limit + 1]);
    const page = rows.slice(0, options.limit);
    return { data: page.map(resource), ...(rows.length > options.limit ? { next: String(page.at(-1)!.sequence) } : {}) };
  }

  async latestStatus(id: string) {
    const rows = await this.read(`SELECT event_id, event_type, payload, processed_at FROM ${this.events}
      WHERE session_id = ? AND NOT is_input AND event_type IN ('session.status_running', 'session.status_idle', 'session.status_rescheduled')
      ORDER BY sequence DESC LIMIT 1`, [id]);
    return rows[0] && resource(rows[0]);
  }

  async statuses(ids: readonly string[]) {
    const result = new Map<string, ReturnType<typeof workStatus>>();
    if (!ids.length) return result;
    // One indexed page. Reading status never scans the inbox or parses an event.
    const rows = await this.read(`SELECT session_id, execution_state, lease_until > ${this.now} AS held
      FROM ${this.table} WHERE session_id IN (${ids.map(() => "?").join(", ")})`, [...ids]);
    for (const row of rows) result.set(String(row.session_id), workStatus(row.execution_state as ExecutionState, !!row.held));
    return result;
  }

  readonly refreshes: SessionRefreshes = {
    schedule: async (id, at, fence) => {
      await this.read(`UPDATE ${this.table} SET refresh_at = ?, refresh_origin = NULL
        WHERE session_id = ? AND lease_owner = ? AND fence = ? AND lease_until > ${this.now}`, [at, id, this.ownerId, fence]);
    },
    defer: async (id, at, until) => {
      await this.read(`UPDATE ${this.table} SET refresh_origin = ?, refresh_at = ?
        WHERE session_id = ? AND lease_owner IS NULL AND refresh_at < ? AND COALESCE(refresh_origin, refresh_at) = ?`,
      [at, until, id, until, at]);
    },
    due: async () => {
      const rows = await this.read(`SELECT session_id, COALESCE(refresh_origin, refresh_at) AS origin FROM ${this.table}
        WHERE refresh_at <= ${this.now} AND lease_owner IS NULL ORDER BY refresh_at LIMIT 32`, []);
      return rows.map(row => ({ sessionId: String(row.session_id), at: Number(row.origin) }));
    },
  };

  async peek(id: string) {
    return (await this.read(`SELECT 1 FROM ${this.table} WHERE session_id = ? AND lease_until > ${this.now}`, [id])).length > 0;
  }

  protected lease(sessionId: string, fence: number, row: SqlRow, started: number): WorkLease {
    const controller = new AbortController();
    // The lease excludes other output writers. This indexed tail lookup also
    // covers a previous holder that committed an idle but lost its receipt.
    const settle = `settled_through = (SELECT e.sequence FROM ${this.events} e
      WHERE e.session_id = ${this.table}.session_id ORDER BY e.sequence DESC LIMIT 1)`;
    const { signal } = controller;
    // Count from before the database call. A delayed response cannot extend a lease.
    let deadline = started + this.ttlMs;
    const assertCurrent = () => {
      if (signal.aborted || performance.now() >= deadline) {
        controller.abort();
        throw new WorkLeaseLostError(sessionId);
      }
    };
    return {
      sessionId, fence, signal, assertCurrent,
      report: row.report_state == null ? undefined : decodeJson<ReportState>(row.report_state),
      pendingReport: row.report_pending != null,
      state: row.execution_state as ExecutionState, stopped: !!row.stopped,
      cursor: row.projection_cursor == null ? undefined : String(row.projection_cursor),
      failures: Number(row.failures ?? 0), abandoned: !!row.abandoned,
      retry: row.execution_state === "retry_wait",
      terminate: async () => {
        assertCurrent();
        if (row.execution_state === "terminated") return;
        const closed = await this.changeLease(sessionId, fence, "execution_state = 'terminated', report_pending = NULL, report_due = NULL, refresh_at = NULL, refresh_origin = NULL",
          `AND execution_state IN ('idle','failed','waiting_input') AND NOT EXISTS
           (SELECT 1 FROM ${this.events} e WHERE e.session_id = ${this.table}.session_id AND e.is_input AND e.processed_at IS NULL)`);
        if (!closed) throw new ManagedConflictError("Session still executing");
      },
      renew: async () => {
        if (signal.aborted) return false;
        const sent = performance.now();
        if (!await this.renewLease(sessionId, fence)) controller.abort();
        else deadline = sent + this.ttlMs;
        return !signal.aborted;
      },
      clearWake: async () => {
        if (!signal.aborted && !await this.changeLease(sessionId, fence, "woken = false")) {
          // A MySQL UPDATE can report zero changes for an already clear wake.
          assertCurrent();
        }
      },
      reschedule: async reason => {
        if (signal.aborted) return;
        controller.abort();
        await this.changeLease(sessionId, fence, `lease_owner = NULL, lease_until = NULL, woken = TRUE,
          execution_state = CASE WHEN execution_state = 'terminated' THEN execution_state ELSE 'retry_wait' END,
          ${reason === "handoff" ? "retry_at = NULL" : `retry_at = ${this.now}
            + CAST(LEAST(60000, 500 * POWER(2, LEAST(7, failures))) AS ${this.integerType}),
          failures = failures + 1`}`);
      },
      settleOutput: async () => {
        assertCurrent();
        if (!await this.changeLease(sessionId, fence, `${settle}, failures = 0`)) throw new WorkLeaseLostError(sessionId);
      },
      release: async state => {
        if (signal.aborted) return;
        controller.abort();
        let fields = `${settle}, lease_owner = NULL, lease_until = NULL, retry_at = NULL, failures = 0`;
        if (state && ["idle", "waiting_input", "waiting_child", "failed"].includes(state)) {
          // An input that raced the last pull retains both its wake and queued state.
          fields += `, execution_state = CASE WHEN execution_state = 'terminated' THEN execution_state
            WHEN woken AND (execution_state = 'queued' OR '${state}' IN ('idle','failed')) THEN 'queued'
            ELSE '${state}' END`;
        }
        if (!await this.changeLease(sessionId, fence, fields)) throw new WorkLeaseLostError(sessionId);
      },
    };
  }
}

function resource(row: SqlRow): ManagedEventResource {
  return {
    ...decodeJson(row.payload), id: String(row.event_id), type: String(row.event_type),
    ...(row.input_disposition != null ? { disposition: row.input_disposition } : {}),
    processed_at: row.processed_at == null ? null : new Date(Number(row.processed_at)).toISOString(),
  } as ManagedEventResource;
}
