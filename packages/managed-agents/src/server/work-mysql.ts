import type { ManagedEventResource } from "../protocol/types.ts";
import { tasksDDL } from "./tasks-sql.ts";
import type { InboxEntry } from "./inbox.ts";
import { initialReport } from "./reports.ts";
import { admissionEffect, isControl, isDisposable } from "./internal-events.ts";
import type { InputOutcome } from "./work.ts";
import { identifier, mysqlRows } from "./sql.ts";
import type { MysqlConnection, MysqlExecutor, MysqlPool } from "./sql.ts";
import { eventTable, SqlWork } from "./work-sql.ts";
import type { WorkOptions } from "./work-sql.ts";
import { ManagedConflictError } from "./errors.ts";
import { outputState, isStatusEvent, WorkLeaseLostError } from "./work.ts";
import type { SessionAdmission, SessionWork, WorkLease } from "./work.ts";

const NOW = "CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000 AS UNSIGNED)";
export interface MysqlSessionWorkOptions extends WorkOptions { readonly pool: MysqlPool }

/** Separate statements so callers never need to enable multi-statement queries. */
export function mysqlSessionWorkDDL(table = "managed_session_work", eventsTable?: string): readonly string[] {
  identifier(table);
  const events = eventTable(table, eventsTable);
  return [
    ...tasksDDL(table, true),
    `CREATE TABLE IF NOT EXISTS ${table} (
      session_id VARBINARY(128) PRIMARY KEY,
      woken BOOLEAN NOT NULL DEFAULT FALSE,
      lease_owner VARBINARY(255),
      lease_until BIGINT,
      fence BIGINT NOT NULL DEFAULT 0,
      execution_state VARCHAR(24) NOT NULL DEFAULT 'idle',
      projection_cursor VARCHAR(255),
      settled_through BIGINT,
      failures INT NOT NULL DEFAULT 0,
      retry_at BIGINT,
      refresh_at BIGINT,
      report_state JSON,
      report_pending VARCHAR(128),
      report_due BIGINT,
      stopped BOOLEAN NOT NULL DEFAULT FALSE,
      refresh_origin BIGINT,
      INDEX idx_refresh (refresh_at),
      INDEX idx_reports (report_due),
      INDEX idx_wake (woken, lease_until, retry_at),
      INDEX idx_lease (lease_until)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS ${events} (
      sequence BIGINT AUTO_INCREMENT PRIMARY KEY,
      session_id VARBINARY(128) NOT NULL,
      event_id VARBINARY(128) NOT NULL,
      event_type VARCHAR(64) NOT NULL,
      is_input BOOLEAN NOT NULL,
      payload JSON NOT NULL,
      accepted_at BIGINT,
      processed_at BIGINT,
      processed_after BIGINT,
      input_disposition VARCHAR(12),
      request_digest CHAR(64),
      request_size SMALLINT,
      UNIQUE KEY uk_event (session_id, event_id),
      INDEX idx_history (session_id, sequence),
      INDEX idx_pending (session_id, is_input, processed_at, sequence)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  ];
}

export class MysqlSessionWork extends SqlWork implements SessionWork {
  protected readonly now = NOW;
  protected readonly messageMode = "payload->>'$.mode'";
  protected readonly integerType = "UNSIGNED";
  private readonly pool: MysqlPool;
  constructor(options: MysqlSessionWorkOptions) {
    super(options);
    this.pool = options.pool;
  }

  protected read(sql: string, params: unknown[]) { return mysqlRows(this.pool, sql, params); }

  private async transaction<T>(run: (db: MysqlConnection) => Promise<T>): Promise<T> {
    const db = await this.pool.getConnection();
    try {
      // A polling worker must not hold gap locks on tomorrow's wake-ups.
      await db.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
      await db.beginTransaction();
      const result = await run(db);
      await db.commit();
      return result;
    } catch (error) {
      await db.rollback().catch(() => {});
      throw error;
    } finally { db.release(); }
  }

  private async setWake(db: MysqlExecutor, id: string) {
    await db.query(`INSERT INTO ${this.table} (session_id, woken) VALUES (?, TRUE)
      ON DUPLICATE KEY UPDATE woken = TRUE`, [id]);
  }

  async wake(id: string) { await this.setWake(this.pool, id); }

  async register(id: string, reportTo?: string) {
    await this.pool.query(`INSERT INTO ${this.table} (session_id, report_state) VALUES (?, ?) ON DUPLICATE KEY UPDATE session_id=session_id`,
      [id, reportTo ? JSON.stringify(initialReport(reportTo)) : null]);
  }

  protected async appendInputs(id: string, entries: readonly InboxEntry[], admission?: SessionAdmission) {
    await this.transaction(async db => {
      const effect = admissionEffect(entries);
      const notify = effect.wake === "always" ? "TRUE" : effect.wake === "never" ? "FALSE" : "NOT stopped";
      const wake = `woken = IF(execution_state = 'terminated', woken, woken OR ${notify}),
          stopped = COALESCE(?, stopped),
          execution_state = IF((${notify}) AND (execution_state IN ('idle','failed')
            OR (execution_state = 'waiting_input' AND ?)), 'queued', execution_state)`;
      if (admission) await db.query(`UPDATE ${this.table} SET ${wake} WHERE session_id = ?`, [effect.stopped ?? null, isControl(entries), id]);
      else await db.query(`INSERT INTO ${this.table} (session_id, woken, execution_state, stopped) VALUES (?, TRUE, 'queued', ?)
        ON DUPLICATE KEY UPDATE ${wake}`, [id, effect.stopped ?? false, effect.stopped ?? null, isControl(entries)]);
      const [row] = await mysqlRows(db, `SELECT execution_state FROM ${this.table} WHERE session_id = ?`, [id]);
      if (!row || row.execution_state === "terminated") {
        if (isDisposable(entries)) return;
        throw new ManagedConflictError("Session is archived");
      }
      const first = entries[0];
      if (first?.capacity !== undefined) {
        // The work row serializes this count with every append and settlement.
        const [count] = await mysqlRows(db, `SELECT count(*) AS n FROM ${this.events} WHERE session_id = ?
          AND is_input AND processed_at IS NULL AND event_type = 'external.message' AND payload->>'$.source' = 'peer'
          AND event_id <> ?`, [id, first.event.id]);
        if (Number(count?.n) + effect.peers > first.capacity) {
          if (!(await mysqlRows(db, `SELECT 1 FROM ${this.events} WHERE session_id = ? AND event_id = ?`, [id, first.event.id])).length)
            throw new ManagedConflictError("mailbox_full");
        }
      }
      if (entries.length) await db.query(`INSERT INTO ${this.events}
        (session_id, event_id, event_type, is_input, payload, accepted_at, input_disposition, request_digest, request_size)
        VALUES ${entries.map(() => "(?, ?, ?, TRUE, ?, ?, 'pending', ?, ?)").join(", ")}`,
        entries.flatMap(({ event: { id: eventId, type, processed_at: _, disposition: _disposition, ...body }, acceptedAt, delivery }) =>
          [id, eventId, type, JSON.stringify(body), acceptedAt, delivery?.digest ?? null, delivery?.count ?? null]));
    });
  }

  private async lockHolder(db: MysqlConnection, id: string, fence: number) {
    const rows = await mysqlRows(db, `SELECT session_id FROM ${this.table}
      WHERE session_id = ? AND lease_owner = ? AND fence = ? AND lease_until > ${NOW} FOR UPDATE`,
      [id, this.ownerId, fence]);
    if (!rows.length) throw new WorkLeaseLostError(id);
  }

  async settleInputs(id: string, ids: readonly string[], outcome: InputOutcome, fence: number) {
    await this.transaction(async db => {
      await this.lockHolder(db, id, fence);
      if (ids.length) await db.query(`UPDATE ${this.events} AS input
        JOIN (SELECT MAX(sequence) AS last_seq FROM ${this.events} WHERE session_id = ?) AS boundary ON TRUE
        SET input.processed_at = ${NOW}, input.processed_after = boundary.last_seq, input.input_disposition = ?
        WHERE input.session_id = ? AND input.is_input = TRUE AND input.processed_at IS NULL
          AND input.event_id IN (${ids.map(() => "?").join(", ")})`, [id, outcome, id, ...ids]);
    });
  }

  async recordOutput(id: string, events: readonly ManagedEventResource[], fence: number, cursor?: string) {
    if (!events.length) return;
    await this.transaction(async db => {
      await this.lockHolder(db, id, fence);
      // All writes for this session take the work row first. Only newly inserted statuses
      // can advance the summary, including when a whole batch is retried after a disconnect.
      const known = await mysqlRows(db, `SELECT event_id FROM ${this.events} WHERE session_id = ?
        AND event_id IN (${events.map(() => "?").join(", ")})`, [id, ...events.map(e => e.id)]);
      const seen = new Set(known.map(row => String(row.event_id)));
      const fresh = events.filter(e => {
        if (seen.has(e.id)) return false;
        seen.add(e.id);
        return true;
      });
      if (fresh.length) await db.query(`INSERT INTO ${this.events} (session_id, event_id, event_type, is_input, payload, processed_at)
        VALUES ${fresh.map(() => "(?, ?, ?, FALSE, ?, " + NOW + ")").join(", ")}`,
        fresh.flatMap(({ id: eventId, type, processed_at: _, ...body }) => [id, eventId, type, JSON.stringify(body)]));
      const status = fresh.findLast(isStatusEvent);
      if (status || cursor !== undefined) await db.query(`UPDATE ${this.table}
        SET execution_state = IF(execution_state = 'terminated', execution_state, COALESCE(?, execution_state)), projection_cursor = COALESCE(?, projection_cursor)
        WHERE session_id = ?`, [status ? outputState(status) : null, cursor ?? null, id]);
    });
  }

  async purge(id: string) {
    await this.transaction(async db => {
      await db.query(`DELETE FROM ${this.table} WHERE session_id = ?`, [id]);
      await db.query(`DELETE FROM ${this.events} WHERE session_id = ?`, [id]);
    });
  }

  async claim() {
    const started = performance.now();
    return this.transaction(async db => {
      // Skip all dormant rows in the lease index, even with an empty queue.
      const expired = await mysqlRows(db, `SELECT session_id, fence, failures, execution_state, projection_cursor, stopped, report_state, report_pending FROM ${this.table}
        WHERE lease_until IS NOT NULL AND lease_until <= ${NOW}
        ORDER BY lease_until LIMIT 1 FOR UPDATE SKIP LOCKED`);
      const row = expired[0] ?? (await mysqlRows(db, `SELECT session_id, fence, failures, execution_state, projection_cursor, stopped, report_state, report_pending FROM ${this.table}
        WHERE woken = TRUE AND lease_until IS NULL AND (retry_at IS NULL OR retry_at <= ${NOW}) LIMIT 1 FOR UPDATE SKIP LOCKED`))[0];
      if (row) return this.take(db, String(row.session_id), { ...row, abandoned: expired.length > 0 }, started);
    });
  }

  async acquire(id: string) {
    const started = performance.now();
    return this.transaction(async db => {
      await db.query(`INSERT INTO ${this.table} (session_id) VALUES (?) ON DUPLICATE KEY UPDATE session_id = session_id`, [id]);
      const [row] = await mysqlRows(db, `SELECT fence, failures, execution_state, projection_cursor, stopped, report_state, report_pending, lease_owner IS NOT NULL AS abandoned FROM ${this.table}
        WHERE session_id = ? AND (lease_until IS NULL OR lease_until <= ${NOW}) FOR UPDATE`, [id]);
      if (row) return this.take(db, id, row, started);
    });
  }

  private async take(db: MysqlConnection, id: string, row: Record<string, unknown>, started: number): Promise<WorkLease> {
    // A holder that let its lease lapse counts as a failure: that bounds work which kills every
    // worker that takes it.
    const failures = Number(row.failures) + (row.abandoned ? 1 : 0);
    await db.query(`UPDATE ${this.table} SET lease_owner = ?, lease_until = ${NOW} + ?, failures = ?,
      fence = fence + 1, woken = FALSE WHERE session_id = ?`, [this.ownerId, this.ttlMs, failures, id]);
    return this.lease(id, Number(row.fence) + 1, { ...row, failures }, started);
  }

  protected async renewLease(id: string, fence: number) {
    const [result] = await this.pool.query(`UPDATE ${this.table} SET lease_until = ${NOW} + ?
      WHERE session_id = ? AND lease_owner = ? AND fence = ? AND lease_until > ${NOW}`, [this.ttlMs, id, this.ownerId, fence]);
    return (result as { affectedRows: number }).affectedRows > 0;
  }

  protected async changeLease(id: string, fence: number, fields: string, condition = "") {
    const [result] = await this.pool.query(`UPDATE ${this.table} SET ${fields}
      WHERE session_id = ? AND lease_owner = ? AND fence = ? AND lease_until > ${NOW} ${condition}`,
      [id, this.ownerId, fence]);
    return (result as { affectedRows: number }).affectedRows > 0;
  }
}
