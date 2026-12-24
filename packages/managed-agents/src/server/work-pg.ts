/**
 * The work table in Postgres. See `work.ts` for what the table means; this file is the
 * statements.
 *
 * Every operation is ONE statement, and the conditions in their WHERE clauses are the whole
 * mechanism: `claim` and `acquire` only touch a row whose lease is absent or expired; fenced
 * writes only land while this holder still owns the row at this fence. `FOR UPDATE SKIP LOCKED`
 * is what lets any number of workers claim at once without handing two of them the same
 * session and without making them wait for each other.
 *
 * The history lives next to the lease (managed_session_events), not in the framework's journal: what
 * a client sent and what it is shown are the managed layer's records, in its own vocabulary.
 */
import type { PgExecutor } from "operon-agents/advanced";
import type { ManagedEventResource } from "../protocol/types.ts";
import { tasksDDL } from "./tasks-sql.ts";
import type { InboxEntry } from "./inbox.ts";
import { initialReport } from "./reports.ts";
import { admissionEffect, isControl, isDisposable } from "./internal-events.ts";
import type { InputOutcome } from "./work.ts";
import { ManagedConflictError } from "./errors.ts";
import { WorkLeaseLostError } from "./work.ts";
import type { SessionAdmission, SessionWork, WorkLease } from "./work.ts";
import { SqlWork, eventTable } from "./work-sql.ts";
import type { WorkOptions } from "./work-sql.ts";
import { identifier, pgParams } from "./sql.ts";

const NOW = "floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint";

export interface PgSessionWorkOptions extends WorkOptions {
  readonly pool: PgExecutor;
  /** Identifies this holder in the table. Use something a restart changes — a pod name plus a
   *  boot id — so a restarted node does not look like its old self. */
  readonly ownerId: string;
}

/** DDL for the work table. Idempotent; run it once per deployment, before any worker starts. */
export function sessionWorkTableDDL(table = "managed_session_work", eventsTable?: string): string {
  identifier(table);
  const events = eventTable(table, eventsTable);
  return `
CREATE TABLE IF NOT EXISTS ${table} (
  session_id  TEXT PRIMARY KEY,
  woken       BOOLEAN NOT NULL DEFAULT false,
  lease_owner TEXT,
  lease_until BIGINT,
  fence BIGINT NOT NULL DEFAULT 0,
  execution_state TEXT NOT NULL DEFAULT 'idle',
  projection_cursor TEXT,
  settled_through BIGINT,
  failures INT NOT NULL DEFAULT 0,
  retry_at BIGINT,
  refresh_at BIGINT,
  report_state JSONB,
  report_pending VARCHAR(128),
  report_due BIGINT,
  stopped BOOLEAN NOT NULL DEFAULT FALSE,
  refresh_origin BIGINT
);
CREATE INDEX IF NOT EXISTS ${table}_reports_idx ON ${table} (report_due) WHERE report_due IS NOT NULL;
CREATE INDEX IF NOT EXISTS ${table}_refresh_idx ON ${table} (refresh_at) WHERE refresh_at IS NOT NULL;
-- Partial: only rows a claim could take are indexed, so a claim costs a range read over the
-- backlog and the sessions currently running — never over every session that ever existed.
CREATE INDEX IF NOT EXISTS ${table}_claim_idx
  ON ${table} (lease_until)
  WHERE woken OR lease_owner IS NOT NULL;
CREATE TABLE IF NOT EXISTS ${events} (
  sequence     BIGSERIAL PRIMARY KEY,
  session_id   TEXT NOT NULL,
  event_id     TEXT NOT NULL,
  event_type   TEXT NOT NULL,
  is_input     BOOLEAN NOT NULL,
  payload      JSONB NOT NULL,
  accepted_at  BIGINT,
  processed_at BIGINT,
  processed_after BIGINT,
  input_disposition VARCHAR(12),
  request_digest CHAR(64),
  request_size SMALLINT,
  UNIQUE (session_id, event_id)
);
CREATE INDEX IF NOT EXISTS ${events}_session_idx ON ${events} (session_id, sequence);
CREATE INDEX IF NOT EXISTS ${events}_pending_idx
  ON ${events} (session_id, sequence)
  WHERE is_input AND processed_at IS NULL;
${tasksDDL(table, false).join(";\n")};
`;
}

export class PgSessionWork extends SqlWork implements SessionWork {
  private readonly pool: PgExecutor;
  protected readonly now = NOW;
  protected readonly messageMode = "payload->>'mode'";
  protected readonly integerType = "BIGINT";
  constructor(options: PgSessionWorkOptions) {
    super(options);
    this.pool = options.pool;
  }

  protected async read(sql: string, params: unknown[]) {
    return (await this.pool.query(pgParams(sql), params)).rows;
  }

  async register(id: string, reportTo?: string): Promise<void> {
    await this.pool.query(`INSERT INTO ${this.table} (session_id, report_state) VALUES ($1, $2::jsonb) ON CONFLICT (session_id) DO NOTHING`,
      [id, reportTo ? JSON.stringify(initialReport(reportTo)) : null]);
  }

  protected async appendInputs(sessionId: string, entries: readonly InboxEntry[], admission?: SessionAdmission): Promise<void> {
    const { stopped, peers, wake } = admissionEffect(entries);
    const notify = wake === "always" ? "TRUE" : wake === "never" ? "FALSE" : `NOT ${this.table}.stopped`;
    // One statement: the events and the wake commit together, so no claim can see the wake
    // without the events or the events without the wake.
    const { rows } = await this.pool.query(
      `WITH wake AS (
         ${admission ? `UPDATE ${this.table}` : `INSERT INTO ${this.table} (session_id, woken, execution_state, stopped)
         VALUES ($1, true, 'queued', COALESCE($6::boolean, false)) ON CONFLICT (session_id) DO UPDATE`} SET
           woken = ${this.table}.woken OR ${notify},
           stopped = COALESCE($6::boolean, ${this.table}.stopped),
           execution_state = CASE WHEN (${notify}) AND (${this.table}.execution_state IN ('idle','failed')
             OR (${this.table}.execution_state = 'waiting_input' AND $3::boolean)) THEN 'queued'
             ELSE ${this.table}.execution_state END
         WHERE ${admission ? "session_id = $1 AND " : ""}${this.table}.execution_state <> 'terminated'
           AND ($8::int IS NULL OR (SELECT count(*) FROM ${this.events}
             WHERE session_id = $1 AND is_input AND processed_at IS NULL
               AND event_type = 'external.message' AND payload->>'source' = 'peer') + $7::int <= $8::int)
         RETURNING session_id),
       accepted AS (
         INSERT INTO ${this.events} (session_id, event_id, event_type, is_input, payload, accepted_at,
           input_disposition, request_digest, request_size)
         SELECT wake.session_id, entry->>'id', entry->>'type', true,
                entry - 'id' - 'type' - 'processed_at' - 'accepted_at' - 'disposition', (entry->>'accepted_at')::bigint,
                'pending', CASE WHEN n = 1 THEN $4::text END, CASE WHEN n = 1 THEN $5::smallint END
           FROM wake CROSS JOIN jsonb_array_elements($2::jsonb) WITH ORDINALITY AS t(entry, n)
          ORDER BY n)
       SELECT session_id FROM wake`,
      [sessionId, JSON.stringify(entries.map(entry => ({ ...entry.event, accepted_at: entry.acceptedAt }))), isControl(entries),
        entries[0]?.delivery?.digest ?? null, entries[0]?.delivery?.count ?? null, stopped ?? null, peers, entries[0]?.capacity ?? null],
    );
    if (!rows.length && entries[0]?.capacity !== undefined) {
      const [row] = await this.read(`SELECT execution_state,
        EXISTS (SELECT 1 FROM ${this.events} WHERE session_id = ? AND event_id = ?) AS duplicate
        FROM ${this.table} WHERE session_id = ?`, [sessionId, entries[0].event.id, sessionId]);
      if (row?.duplicate) return;
      if (row && row.execution_state !== "terminated") throw new ManagedConflictError("mailbox_full");
    }
    if (!rows.length && !isDisposable(entries)) throw new ManagedConflictError("Session is archived");
  }

  async wake(sessionId: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${this.table} (session_id, woken) VALUES ($1, true)
       ON CONFLICT (session_id) DO UPDATE SET woken = true`,
      [sessionId],
    );
  }

  async settleInputs(sessionId: string, ids: readonly string[], outcome: InputOutcome, fence: number): Promise<void> {
    const { rows } = await this.pool.query(
      `WITH holder AS (${this.holderQuery()}),
            done AS (
              UPDATE ${this.events} SET processed_at = ${NOW}, input_disposition = $5,
                processed_after = (SELECT MAX(sequence) FROM ${this.events} WHERE session_id = $1)
               WHERE session_id IN (SELECT session_id FROM holder)
                 AND event_id = ANY($4::text[]) AND is_input AND processed_at IS NULL)
       SELECT session_id FROM holder`,
      [sessionId, this.ownerId, fence, [...ids], outcome],
    );
    if (rows.length === 0) throw new WorkLeaseLostError(sessionId);
  }

  async recordOutput(sessionId: string, events: readonly ManagedEventResource[], fence: number, cursor?: string): Promise<void> {
    if (events.length === 0) return;
    const { rows } = await this.pool.query(
      `WITH holder AS (${this.holderQuery()}),
            saved AS (
              INSERT INTO ${this.events} (session_id, event_id, event_type, is_input, payload, processed_at)
              SELECT holder.session_id, e->>'id', e->>'type', false, e - 'id' - 'type' - 'processed_at', ${NOW}
                FROM holder CROSS JOIN jsonb_array_elements($4::jsonb) WITH ORDINALITY AS t(e, n)
               ORDER BY n
              ON CONFLICT (session_id, event_id) DO NOTHING
              RETURNING sequence, event_type, payload),
            latest AS (
              SELECT event_type, payload FROM saved
               WHERE event_type IN ('session.status_running', 'session.status_idle', 'session.status_rescheduled')
               ORDER BY sequence DESC LIMIT 1),
            summary AS (
              UPDATE ${this.table} SET
                execution_state = CASE WHEN execution_state = 'terminated' THEN execution_state ELSE COALESCE((SELECT CASE
                  WHEN event_type <> 'session.status_idle' THEN 'running'
                  WHEN payload->'stop_reason'->>'type' = 'requires_action' THEN 'waiting_input'
                  ELSE 'idle' END FROM latest), execution_state) END,
                projection_cursor = COALESCE($5::text, projection_cursor)
              WHERE session_id IN (SELECT session_id FROM holder)
                AND ($5::text IS NOT NULL OR EXISTS (SELECT 1 FROM latest)))
       SELECT session_id FROM holder`,
      [sessionId, this.ownerId, fence, JSON.stringify(events), cursor ?? null],
    );
    if (rows.length === 0) throw new WorkLeaseLostError(sessionId);
  }

  async purge(sessionId: string): Promise<void> {
    await this.pool.query(
      `WITH gone AS (DELETE FROM ${this.events} WHERE session_id = $1)
       DELETE FROM ${this.table} WHERE session_id = $1`,
      [sessionId],
    );
  }

  async claim(): Promise<WorkLease | undefined> {
    // Woken and unheld, or held past its TTL by a holder that never released: both are work.
    // The subquery picks one such row and locks it; `SKIP LOCKED` steps over rows another
    // claim is taking at this moment instead of waiting for it. A holder that let its lease lapse
    // counts as a failure: that bounds work which kills every worker that takes it. ASC NULLS LAST
    // follows the partial index and offers expired leases before new wakes.
    const started = performance.now();
    const { rows } = await this.pool.query(
      `UPDATE ${this.table} w
          SET lease_owner = $1, lease_until = ${NOW} + $2::bigint,
              fence = w.fence + 1, woken = false,
              failures = w.failures + CASE WHEN candidate.abandoned THEN 1 ELSE 0 END
         FROM (
           SELECT session_id, lease_owner IS NOT NULL AS abandoned FROM ${this.table}
           WHERE (woken OR lease_owner IS NOT NULL)
             AND (retry_at IS NULL OR retry_at <= ${NOW})
             AND (lease_until IS NULL OR lease_until <= ${NOW})
           ORDER BY lease_until ASC NULLS LAST
           LIMIT 1 FOR UPDATE SKIP LOCKED) candidate
        WHERE w.session_id = candidate.session_id
        RETURNING w.session_id, w.fence, w.failures, w.execution_state, w.projection_cursor, w.stopped, w.report_state, w.report_pending, candidate.abandoned`,
      [this.ownerId, this.ttlMs],
    );
    const row = rows[0];
    return row === undefined ? undefined : this.lease(String(row.session_id), Number(row.fence), row, started);
  }

  async acquire(sessionId: string): Promise<WorkLease | undefined> {
    const started = performance.now();
    // Insert the row if absent, take it if free or expired. The WHERE on the DO UPDATE is the
    // compare-and-set: a live lease held elsewhere leaves the row untouched and returns nothing.
    const { rows } = await this.pool.query(
      `INSERT INTO ${this.table} (session_id, lease_owner, lease_until, fence, woken)
       VALUES ($1, $2, ${NOW} + $3::bigint, 1, false)
       ON CONFLICT (session_id) DO UPDATE
         SET lease_owner = EXCLUDED.lease_owner,
             lease_until = EXCLUDED.lease_until,
             fence = ${this.table}.fence + 1,
             woken = false,
             failures = ${this.table}.failures + CASE WHEN ${this.table}.lease_owner IS NULL THEN 0 ELSE 1 END
         WHERE ${this.table}.lease_until IS NULL OR ${this.table}.lease_until <= ${NOW}
       RETURNING fence, failures, execution_state, projection_cursor, stopped, report_state, report_pending,
         failures > 0 AND execution_state <> 'retry_wait' AS abandoned`,
      [sessionId, this.ownerId, this.ttlMs],
    );
    const fence = rows[0]?.fence;
    return fence === undefined ? undefined : this.lease(sessionId, Number(fence), rows[0]!, started);
  }

  /** `$1` session, `$2` owner, `$3` fence: the row, locked, only while this holder has it. */
  private holderQuery(): string {
    return `SELECT session_id FROM ${this.table}
             WHERE session_id = $1 AND lease_owner = $2 AND fence = $3 AND lease_until > ${NOW}
             FOR UPDATE`;
  }

  protected async renewLease(id: string, fence: number) {
    const { rows } = await this.pool.query(
      `UPDATE ${this.table} SET lease_until = ${NOW} + $3::bigint
        WHERE session_id = $1 AND lease_owner = $2 AND fence = $4 AND lease_until > ${NOW} RETURNING 1`,
      [id, this.ownerId, this.ttlMs, fence],
    );
    return rows.length > 0;
  }

  protected async changeLease(id: string, fence: number, fields: string, condition = "") {
    const { rows } = await this.pool.query(`UPDATE ${this.table} SET ${fields}
      WHERE session_id = $1 AND lease_owner = $2 AND fence = $3 AND lease_until > ${NOW} ${condition} RETURNING 1`,
      [id, this.ownerId, fence]);
    return rows.length > 0;
  }
}
