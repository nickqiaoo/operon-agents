/**
 * The work table: a session's managed event log, and who is running the session.
 *
 * Two kinds of rows, one per session plus one per event:
 *
 *  - The session row says "something was sent since a holder last looked" (`woken`) and who
 *    holds the lease. Taking the lease IS the claim; there is no separate dispatched state.
 *  - Event rows are the session's history in the managed vocabulary: every event a client sent
 *    (pending until processed, see `inbox.ts`) and every event a worker emitted.
 *
 * Input moves by PULL. `append` persists inputs and the decision to wake in one commit.
 * Silent reports and stopped background results wait for the next conversation. Idle workers claim woken sessions; a worker
 * that already holds a session polls `pending` on its own schedule. Nothing in the API knows
 * which node runs a session, and nothing pushes to one.
 *
 * Writes a holder makes (`settleInputs`, `recordOutput`) are fenced: a holder whose lease was
 * taken over cannot write into its successor's history.
 */
import type { InputDisposition, ManagedEventResource, ManagedSessionStatus } from "../protocol/types.ts";
import type { InboxEntry, InboxQuery } from "./inbox.ts";
import type { ReportState, ReportRecord } from "./reports.ts";
import type { ManagedTaskStore } from "./tasks.ts";

/** The scheduling state is durable even when no worker holds the session. */
export type ExecutionState = "idle" | "queued" | "running" | "waiting_input" | "waiting_child" | "retry_wait" | "failed" | "terminated";
export type RestingState = "idle" | "waiting_input" | "waiting_child" | "failed";
export type InputOutcome = Exclude<InputDisposition, "pending">;

export interface WorkLease {
  /** Snapshot taken by the claim, before any new output. */
  readonly state?: ExecutionState;
  readonly stopped?: boolean;
  readonly report?: ReportState;
  readonly pendingReport?: boolean;
  readonly cursor?: string;
  readonly abandoned?: boolean;
  /** Throws synchronously if this holder can no longer issue runtime writes. */
  assertCurrent(): void;
  /** Close admission atomically with checking for unprocessed input. */
  terminate(): Promise<void>;
  readonly sessionId: string;
  /** Monotonic fencing token, bumped on every take of this row. */
  readonly fence: number;
  /** The previous holder rescheduled the work. One that died instead left the lease `abandoned`. */
  readonly retry?: boolean;
  /** Holds in a row that ended in a failure, or that nobody ended because the holder died. A
   *  finished turn or a release sets it back to zero. Missing on a backend that does not count. */
  readonly failures?: number;
  /** Aborts when the lease is lost or released. Treat it as a cancel. */
  readonly signal: AbortSignal;
  /** Heartbeat. False when the lease is gone — taken over, or expired — and the signal aborted. */
  renew(): Promise<boolean>;
  /**
   * Clear this session's wake before a final look at `pending`. Anything appended after this
   * call wakes the row again, so a holder that finds nothing to do and releases cannot strand
   * an input that arrived meanwhile — the next claim takes it.
   */
  clearWake(): Promise<void>;
  /** Publish a completed turn while retaining the lease for another turn or a resident job. */
  settleOutput(): Promise<void>;
  /** Give the row back and atomically expose the final result. Preserve a concurrent wake. */
  release(state?: RestingState): Promise<void>;
  /** Atomically release with the work unfinished. A failure counts, and makes the next claim wait
   *  out a bounded backoff. A handoff does neither: the work is fine, this holder is leaving. */
  reschedule(reason: "failure" | "handoff"): Promise<void>;
}

export interface EventPageOptions {
  readonly limit: number;
  /** Bound a run result to output published under the worker's fence. */
  readonly settledOnly?: boolean;
  /** Opaque cursor from a previous page's `next`. */
  readonly page?: string;
  readonly order?: "asc" | "desc";
}

export interface EventPage {
  readonly data: readonly ManagedEventResource[];
  readonly next?: string;
}

/** Public inputs must target an existing session. A volatile queue may check
 * the persistent catalog again when reconstructing its first row after restart. */
export type SessionAdmission = "existing" | (() => Promise<boolean>);

/** One durable refresh time per session, independent of the number of remote jobs. */
export interface SessionRefreshes {
  schedule(sessionId: string, at: number | null, fence: number): Promise<void>;
  due(): Promise<readonly { sessionId: string; at: number }[]>;
  /** Preserve the original delivery key when postponing a failed refresh. */
  defer(sessionId: string, at: number, until: number): Promise<void>;
}

export interface SessionWork {
  /** SQL queues are distributed unless the host explicitly selects one process. */
  readonly distributed?: boolean;
  /** Missing on custom backends without durable delegation. */
  readonly tasks?: ManagedTaskStore;
  /** Schedule checks for remote work. Without this, a durable sandbox must
   * notify the host on completion and multi-tenant MCP calls stay attached. */
  readonly refreshes?: SessionRefreshes;
  /** Reserve a dormant admission row before exposing a public session. */
  register?(sessionId: string, reportTo?: string): Promise<void>;
  requestArchive(sessionId: string): Promise<void>;
  reportState(sessionId: string): Promise<ReportState | undefined>;
  reportRecords(sessionId: string, through: string): Promise<readonly ReportRecord[]>;
  saveReport(sessionId: string, fence: number, state: ReportState): Promise<boolean>;
  pendingReports(): Promise<readonly ReportState[]>;
  finishReport(sessionId: string, reportId: string, deferUntil?: number): Promise<void>;
  /** Commit the entire batch and wake atomically. For a keyed delivery compare
   * the first entry's digest and count on a duplicate id: identical retries
   * do nothing, changed batches conflict. Reject missing or sealed public
   * sessions. Internal child dispatch may create a row. */
  append(sessionId: string, entries: readonly InboxEntry[], admission?: SessionAdmission): Promise<void>;
  /** Wake the session without sending anything (deletion uses it to reach a worker). */
  wake(sessionId: string): Promise<void>;
  /** Unprocessed inputs, in the order they were accepted. */
  pending(sessionId: string, query?: InboxQuery): Promise<readonly InboxEntry[]>;
  /** Settle once under the current fence. A retry preserves the first outcome and position. */
  settleInputs(sessionId: string, ids: readonly string[], outcome: InputOutcome, fence: number): Promise<void>;
  /** The input and the history position at which it was consumed. The acceptance
   * position alone can put a previous turn's answer after a queued message. */
  processedInput(sessionId: string, eventId: string): Promise<{ event: ManagedEventResource; after: string } | undefined>;
  /** Commit the derived output and its source record position under the same fence. */
  recordOutput(sessionId: string, events: readonly ManagedEventResource[], fence: number, cursor?: string): Promise<void>;
  /** The history, inputs and outputs interleaved in the order they were written. */
  listEvents(sessionId: string, options: EventPageOptions): Promise<EventPage>;
  /** The most recent `session.status_*` event, if any. */
  latestStatus(sessionId: string): Promise<ManagedEventResource | undefined>;
  /** One page at a time. Sessions without work rows are idle. */
  statuses(ids: readonly string[]): Promise<ReadonlyMap<string, ManagedSessionStatus>>;
  /** Forget the session: its row and its whole history. */
  purge(sessionId: string): Promise<void>;
  /**
   * Lease the next session that is woken, or whose holder let its lease lapse. Undefined when
   * there is none. Concurrent callers never receive the same session.
   */
  claim(): Promise<WorkLease | undefined>;
  /** Lease this one session, or undefined while a live lease is held elsewhere. */
  acquire(sessionId: string): Promise<WorkLease | undefined>;
  /** Advisory: is a live lease held right now? Stale the instant it returns — never gate on it. */
  peek(sessionId: string): Promise<boolean>;
}

/** A claim that did no work must preserve the need to replay committed output,
 * even if there is no pending input. The caller still releases the lease. */
export function restoreWake(work: SessionWork, lease: WorkLease): Promise<void> {
  if (lease.abandoned || lease.retry) return lease.reschedule("handoff");
  return work.wake(lease.sessionId);
}

/** Thrown by fenced writes from a holder that no longer holds the session. */
export class WorkLeaseLostError extends Error {
  constructor(sessionId: string) {
    super(`lease on session "${sessionId}" was lost`);
    this.name = "WorkLeaseLostError";
  }
}

export function isStatusEvent(event: { readonly type: string }): boolean {
  return event.type.startsWith("session.status_");
}

/** Map internal progress to the existing wire vocabulary without inspecting inbox payloads. */
export function workStatus(state: ExecutionState, held: boolean): ManagedSessionStatus {
  switch (state) {
    case "terminated": return "terminated";
    case "waiting_input":
    case "failed": return "idle";
    // end_turn is persisted before teardown. A quiet client polling status
    // must not race the holder when it archives the session after run().
    case "idle": return held ? "running" : "idle";
    case "queued":
    case "waiting_child": return "running";
    case "retry_wait": return "rescheduling";
    case "running": return held ? "running" : "rescheduling";
  }
}

export function outputState(event: ManagedEventResource): ExecutionState | undefined {
  switch (event.type) {
    case "session.status_running":
    case "session.status_rescheduled": return "running";
    case "session.status_idle": return event.stop_reason.type === "requires_action" ? "waiting_input" : "idle";
    default: return;
  }
}
