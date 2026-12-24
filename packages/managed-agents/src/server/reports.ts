import { createHash } from "node:crypto";
import type { ManagedEventResource } from "../protocol/types.ts";
import type { SessionWork, WorkLease } from "./work.ts";

export type SessionReport = {
  readonly id: string;
  readonly from: string;
  readonly status: "completed" | "failed" | "stopped";
  readonly handled: string[];
  readonly pending: string[];
  readonly text: string;
  readonly userMessages: string[];
  readonly commands: string[];
  readonly error?: string;
};

export type ReportState = {
  readonly to: string;
  readonly through: string;
  /** Inputs acknowledged on the boundary itself, including an interrupt without a turn. */
  readonly edge: string[];
  readonly watched: string[];
  readonly latest?: SessionReport;
};

export type ReportRecord = {
  readonly sequence: string;
  readonly processedAfter?: string;
  readonly event: ManagedEventResource;
};

export function initialReport(to: string): ReportState {
  return { to, through: "0", edge: [], watched: [] };
}

/** Keep the machine-readable envelope intact when several threads share a prompt. */
export const REPORT_BUDGET = 32_000;
function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : text.slice(0, Math.max(0, limit - 14)) + " … [truncated]";
}

/** Divide the body budget across reports, retaining every routing and task ID. */
export function renderReport(body: string, limit: number): string {
  if (body.length <= limit) return body;
  const report = JSON.parse(body) as SessionReport;
  const parts = 1 + Number(!!report.error) + Number(report.userMessages.length > 0);
  const share = Math.floor(limit / parts);
  const messages: string[] = [];
  let remaining = share;
  for (const message of report.userMessages) {
    if (remaining < 14) { messages.push("[truncated]"); break; }
    messages.push(truncate(message, remaining));
    remaining -= message.length;
  }
  return JSON.stringify({ ...report, text: truncate(report.text, share), userMessages: messages,
    ...(report.error && { error: truncate(report.error, share) }) });
}

export async function deliverReport(work: SessionWork, state: ReportState): Promise<void> {
  const report = state.latest!;
  await work.append(state.to, [{ acceptedAt: Date.now(), event: {
    id: report.id, type: "external.message", mode: "follow_up", source: "session.report",
    event_id: report.id, actor: report.from, text: JSON.stringify(report), processed_at: null,
  } }], "existing");
  await work.finishReport(report.from, report.id);
}

/** The history position and undelivered envelope are one fenced write.
 * A new holder must finish this delivery before replacing the envelope. */
export class SessionReporter {
  private readonly work: SessionWork;
  private readonly lease: WorkLease;
  private state?: ReportState;

  constructor(work: SessionWork, lease: WorkLease) {
    this.work = work;
    this.lease = lease;
    this.state = lease.report;
  }

  async resume(): Promise<void> {
    const { state, lease, work } = this;
    if (!state) return;
    if (state.latest && lease.pendingReport) await deliverReport(work, state);
    // A replacement worker may already have new instructions when the previous
    // holder lost its lease between acknowledging a stop and saving its report.
    if (lease.retry || lease.abandoned) {
      const records = await work.reportRecords(lease.sessionId, state.through);
      const stop = records.findLast(({ event }) => event.type === "user.interrupt" &&
        event.disposition === "consumed" && !state.edge.includes(event.id));
      if (stop) {
        const boundary = BigInt(stop.processedAfter ?? stop.sequence);
        await this.save(summarize(lease.sessionId, state, records.filter(r => BigInt(r.sequence) <= boundary),
          state.latest?.commands ?? [], true));
      }
    }
  }

  async settle(commands: string[] = [], stopped = false): Promise<void> {
    const { state, lease, work } = this;
    if (!state) return;
    const id = lease.sessionId;
    // The result can be committed while its inbox append is still in flight.
    if (!stopped && await work.tasks?.hasPendingResult(id)) return;
    if (!stopped && (await work.pending(id, { limit: 1, kind: "ready" })).length) return;
    const records = await work.reportRecords(id, state.through);
    await this.save(summarize(id, state, records, commands, stopped));
  }

  private async save(next: ReportState | undefined): Promise<void> {
    if (!next) return;
    const { lease, work } = this;
    const id = lease.sessionId;
    if (!await work.saveReport(id, lease.fence, next)) return;
    this.state = next;
    await deliverReport(work, next);
  }
}

function summarize(id: string, state: ReportState, records: readonly ReportRecord[], commands: string[], stopped: boolean): ReportState | undefined {
  const handled: string[] = [], pending: string[] = [], userMessages: string[] = [], answers: string[] = [];
  let status: SessionReport["status"] | undefined;
  let answer: string | undefined, failure: string | undefined;
  let through = state.through;
  for (const { event, sequence } of records) {
    if (BigInt(sequence) > BigInt(through)) through = sequence;
    if (state.edge.includes(event.id)) continue;
    if (event.type === "user.message") {
      if (event.disposition === "pending") {
        if (event.delegation) pending.push(event.id);
        if (!stopped) return;
      } else if (event.disposition !== "discarded") {
        if (event.delegation) handled.push(event.id);
        else userMessages.push(event.content.map(b => b.text).join("\n"));
      }
    } else if (event.type === "user.interrupt" && event.disposition === "consumed") {
      status = "stopped";
      stopped = true;
    } else if (event.type === "agent.message") {
      answer = event.content.map(b => b.text).join("");
    } else if (event.type === "session.status_idle" && event.stop_reason.type === "end_turn") {
      const reason = event.stop_reason;
      if (reason.outcome === "failed") failure = reason.error.message;
      status = reason.outcome === "cancelled" ? "stopped" : failure ? "failed" : "completed";
      if (answer) answers.push(answer);
      answer = undefined;
    }
  }
  if (stopped && status) status = "stopped";
  if (!status || through === state.through) return;
  const wake = status !== "stopped" && (handled.length > 0 || state.watched.some(task => !commands.includes(task)));
  const key = createHash("sha256").update(JSON.stringify([id, through])).digest("hex");
  const latest: SessionReport = {
    id: (wake ? "report_" : "silent_") + key, from: id, status, handled, pending,
    text: truncate(answers.join("\n\n") || "(No answer)", 12_000),
    userMessages: userMessages.map(text => truncate(text, Math.floor(8000 / userMessages.length))),
    commands, ...(failure ? { error: truncate(failure, 2000) } : {}),
  };
  const edge = records.filter(r => r.processedAfter && BigInt(r.processedAfter) >= BigInt(through)).map(r => r.event.id);
  return { to: state.to, latest, through, edge, watched: wake ? commands : state.watched };
}
