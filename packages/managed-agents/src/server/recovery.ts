import { agentEventFromRecord } from "operon-agents/advanced";
import type { SessionStore } from "operon-agents/advanced";
import type { AgentEvent } from "operon-agents";
import type { ManagedInputResource } from "../protocol/types.ts";
import { outlivesInterrupt } from "./internal-events.ts";
import type { InboxEntry } from "./inbox.ts";
import type { ManagedEventTranslator } from "./wire-events.ts";
import type { OutputChannel } from "./worker-lease.ts";
import type { InputOutcome, SessionWork, WorkLease } from "./work.ts";

/** How far a record's clock may trail the API's acceptance clock and still count as after it. */
const CLOCK_SKEW_MS = 60_000;

interface Recovered {
  /** Messages the journal already consumed or discarded before a crash. */
  readonly outcomes: ReadonlyMap<string, InputOutcome>;
  /** The turn that took them never reached its end. */
  readonly unfinished: boolean;
  readonly orphan?: string;
}

/** Replay feeds the live translator and acknowledgement queue in journal order. */
interface Recovery {
  readonly lease: WorkLease;
  readonly work: SessionWork;
  readonly store: SessionStore;
  readonly translator: ManagedEventTranslator;
  readonly output: OutputChannel;
  readonly inFlight: Map<string, ManagedInputResource>;
  observe(event: AgentEvent, cursor: string, replayed: ReadonlySet<string>): void;
  ack(event: ManagedInputResource, outcome: InputOutcome): void;
}

/** Replay with the same input/output ordering as a live turn. Return whether
 * an already delivered input still needs a response after we subscribe. */
export async function recoverSession(ctx: Recovery, pending: readonly InboxEntry[]): Promise<boolean> {
  const { lease, store, inFlight } = ctx;
  const repairing = lease.retry || lease.abandoned;
  // A clean release with a projection position already acknowledged delivery.
  // Custom tables and previously unprojected transcripts still need the old check.
  if (!repairing && lease.cursor !== undefined) return false;
  // A steer may have bypassed any number of follow-ups, and a stop
  // may now be hiding a delivery made by the previous holder.
  if (repairing) pending = await ctx.work.pending(lease.sessionId);
  const { outcomes, unfinished, orphan } = await recoverDelivered(lease.sessionId, store, pending);
  if (!repairing && !outcomes.size) return false;
  // observe() queues the ACK at message.appended, before projecting the
  // answer. A late ACK would put the result cursor past its own idle.
  for (const { event } of pending) {
    if (outcomes.has(event.id)) inFlight.set(event.id, event);
  }
  await replayOutput(ctx, unfinished && !lease.stopped ? orphan : undefined);
  if (inFlight.size) {
    // A custom store may already have projected the consumption record.
    for (const event of inFlight.values()) ctx.ack(event, outcomes.get(event.id)!);
    inFlight.clear();
    await ctx.output.flush();
  }
  return !lease.stopped && unfinished && [...outcomes.values()].includes("consumed");
}

/**
 * Which of these pending messages a previous holder already put in the conversation, and
 * whether the turn that took them was left open. Reads the transcript backwards and stops at
 * the first record older than the oldest of them. Clean opens with a cursor skip this scan.
 */
async function recoverDelivered(
  sessionId: string, store: SessionStore, entries: readonly InboxEntry[],
): Promise<Recovered> {
  const wanted = new Set(entries.filter((entry) => entry.event.type === "user.message" || entry.event.type === "external.message").map((entry) => entry.event.id));
  const retained = new Set(entries.filter(e => outlivesInterrupt(e.event)).map(e => e.event.id));
  const outcomes = new Map<string, InputOutcome>();
  // The newest turn lifecycle event decides: an open `turn.started` means the run died.
  let unfinished: boolean | undefined;
  let orphan: string | undefined;
  // Harness assembly closes an open turn before replay. Its synthetic
  // failure has no error. Only an unacknowledged input at the very tail
  // can continue, never a turn that already produced model/tool output.
  let tail = true;
  if (wanted.size === 0) return { outcomes, unfinished: false };
  const oldest = entries.reduce((min, e) => Math.min(min, e.acceptedAt), Infinity) - CLOCK_SKEW_MS;
  let after: string | undefined;
  for (;;) {
    const page = await store.readRecordPage({ limit: 128, order: "desc", address: "main", ...(after !== undefined ? { after } : {}) });
    for (const stored of page.data) {
      if (stored.record.time !== undefined && stored.record.time < oldest) return { outcomes, unfinished: unfinished ?? false, orphan };
      const event = agentEventFromRecord(stored.record, sessionId);
      if (tail && event?.type === "turn.ended" && event.reason === "failed" && event.error === undefined && unfinished === undefined) {
        orphan = event.eventId;
      }
      if (event?.type === "turn.started" || event?.type === "turn.paused") tail = false;
      if (tail && event?.type === "message.appended") {
        tail = false;
        const last = steerOutcome(event);
        if (orphan && last && wanted.has(last.id)) unfinished = true;
      }
      if (unfinished === undefined && (event?.type === "turn.started" || event?.type === "turn.ended" || event?.type === "turn.paused")) {
        unfinished = event.type === "turn.started";
      }
      const settled = steerOutcome(event);
      if (settled?.outcome === "discarded" && retained.has(settled.id)) continue;
      if (settled && wanted.delete(settled.id)) {
        outcomes.set(settled.id, settled.outcome);
      }
      if (wanted.size === 0 && unfinished !== undefined) return { outcomes, unfinished, orphan };
    }
    if (page.next === undefined) return { outcomes, unfinished: unfinished ?? false, orphan };
    after = page.next;
  }
}

/** The output log is a projection. Rebuild only the suffix that the last
 * holder failed to commit. No prompts, approvals or tools run during replay. */
async function replayOutput(ctx: Recovery, orphan?: string): Promise<void> {
  let after = ctx.lease.cursor;
  const replayed = new Set<string>();
  let seeded = after === undefined;
  for (;;) {
    const page = await ctx.store.readRecordPage({ address: "main", order: "asc", after, limit: 128 });
    for (const { record, sequence } of page.data) {
      const event = agentEventFromRecord(record, ctx.lease.sessionId);
      if (!event || event.eventId === orphan) continue;
      if (!seeded) {
        await seedOutput(ctx, replayed, sequence);
        seeded = true;
      }
      ctx.observe(event, sequence, replayed);
    }
    await ctx.output.flush();
    if (!page.next) break;
    after = page.next;
  }
}

/** A cursor can split a model request or a parallel tool batch. Reconcile
 * only that boundary against the output tail. The normal open path pays no reads. */
async function seedOutput(ctx: Recovery, replayed: Set<string>, first: string) {
  let page: string | undefined;
  let request: string | undefined;
  tail: do {
    const result = await ctx.work.listEvents(ctx.lease.sessionId, { order: "desc", limit: 64, page });
    for (const e of result.data) {
      if (e.type === "span.model_request_end" || e.type.startsWith("session.status_")) break tail;
      if (e.type === "span.model_request_start") request ??= e.id;
      if (e.type === "agent.tool_use" || e.type === "agent.tool_result") replayed.add(e.id);
    }
    page = result.next;
  } while (page);
  if (request) ctx.translator.restoreRequest(request);
  let after: string | undefined = first;
  do {
    const previous = await ctx.store.readRecordPage({ address: "main", order: "desc", after, limit: 32 });
    for (const { record } of previous.data) {
      const event = agentEventFromRecord(record, ctx.lease.sessionId);
      if (event?.type === "turn.paused") { ctx.translator.seed(event.pending); return; }
      if (event?.type === "turn.started" || event?.type === "turn.ended") return;
      if (event?.type === "message.appended" && event.message.role === "assistant") {
        ctx.translator.seedCalls(event);
        return;
      }
    }
    after = previous.next;
  } while (after);
}

export function steerOutcome(event?: AgentEvent): { id: string; outcome: InputOutcome } | undefined {
  if (!event || (event.address ?? "main") !== "main") return;
  if (event.type === "steer.discarded") {
    return { id: event.steerId, outcome: event.reason === "cancelled" ? "discarded" : "failed" };
  }
  if (event.type !== "message.appended") return;
  const origin = event.origin;
  if (origin !== undefined && "steerId" in origin && typeof origin.steerId === "string") {
    return { id: origin.steerId, outcome: "consumed" };
  }
}
