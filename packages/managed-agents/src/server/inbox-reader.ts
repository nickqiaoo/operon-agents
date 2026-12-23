import type { HarnessSession, PendingRunInterrupt } from "operon-agents";
import type { ManagedInputResource } from "../protocol/types.ts";
import { INBOX_LIMIT, type InboxEntry } from "./inbox.ts";
import type { InputLedger } from "./input-ledger.ts";
import { indexReplies, matchReply, type ReplyIndex } from "./replies.ts";
import type { OutputChannel } from "./worker-lease.ts";
import type { SessionWork, WorkLease } from "./work.ts";

export async function discardInbox(work: SessionWork, lease: WorkLease): Promise<void> {
  for (;;) {
    const entries = await work.pending(lease.sessionId, { limit: INBOX_LIMIT });
    if (!entries.length) return;
    await work.settleInputs(lease.sessionId, entries.map(e => e.event.id), "discarded", lease.fence);
  }
}

export interface InboxPage {
  readonly entries: readonly InboxEntry[];
  /** The pause these entries were matched against. */
  readonly waiting?: ReplyIndex;
}

/** Decides which part of a session's backlog this holder should look at next. */
export class InboxReader {
  /** While a turn runs, reads continue after the entries already handed off on this lease. */
  private cursor?: string;
  private readonly session: HarnessSession<any>;
  private readonly lease: WorkLease;
  private readonly work: SessionWork;
  private readonly output: OutputChannel;
  private readonly ledger: InputLedger;
  private readonly stopping: () => boolean;

  constructor(session: HarnessSession<any>, lease: WorkLease, work: SessionWork, output: OutputChannel, ledger: InputLedger, stopping: () => boolean) {
    this.session = session;
    this.lease = lease;
    this.work = work;
    this.output = output;
    this.ledger = ledger;
    this.stopping = stopping;
  }

  /** Read payloads in bounded pages. During a pause only control inputs can
   * make progress. A late interrupt supersedes even a multi-page backlog. */
  async pull(): Promise<InboxPage> {
    this.ledger.forgetSettled();
    const id = this.session.id;
    const { state } = this.session.status;
    const paused = state === "interrupted";
    const remaining = INBOX_LIMIT - this.ledger.inFlight.size;
    const limit = paused ? INBOX_LIMIT : Math.max(1, remaining);
    const after = state === "running" && remaining > 0 ? this.cursor : undefined;
    const entries = await this.work.pending(id, { limit, after, kind: paused ? "control" : remaining <= 0 ? "interrupt" : undefined });
    let interrupt = entries.findLast(entry => entry.event.type === "user.interrupt");
    if (remaining > 0 && entries.length >= limit) {
      const [last] = await this.work.pending(id, { kind: "interrupt", limit: 1 });
      if (last?.event.type === "user.interrupt") interrupt = last;
    }
    if (interrupt?.sequence && (paused || after || remaining <= 0 || entries.length >= limit)) {
      return { entries: [await this.supersedeWith(interrupt, interrupt.sequence)] };
    }
    if (!paused || !entries.length || interrupt) return { entries };
    const waiting = indexReplies(await this.session.pendingInterruptions());
    return { entries: await this.collectReplies(entries, waiting), waiting };
  }

  /** Only skip entries already handed off on this lease. A resumed turn,
   * a new holder or a pause always looks at the durable backlog again. */
  advance(page: InboxPage): void {
    for (const entry of page.entries) {
      if (!this.ledger.has(entry.event)) break;
      this.cursor = entry.sequence;
    }
  }

  /** The turn is over: read from the start again. */
  rewind(): void { this.cursor = undefined; }

  /** Keep the latest valid answer per pending call. Partial answers remain in
   * the inbox across lease transfers. An unrelated control can run immediately. */
  private async collectReplies(first: readonly InboxEntry[], waiting: ReplyIndex): Promise<readonly InboxEntry[]> {
    const replies = new Map<PendingRunInterrupt, InboxEntry>();
    let page = first;
    for (;;) {
      const other: InboxEntry[] = [];
      const replaced: ManagedInputResource[] = [];
      for (const entry of page) {
        const { event } = entry;
        if (this.ledger.has(event)) continue;
        if (event.type === "user.interrupt" && entry.sequence) return [await this.supersedeWith(entry, entry.sequence)];
        const target = matchReply(waiting, event);
        if (!target) {
          other.push(entry);
          continue;
        }
        const prior = replies.get(target);
        if (prior) replaced.push(prior.event);
        replies.set(target, entry);
      }
      // Await each page's commit before reading more. The retained answers are
      // already durable, even if this holder stops between these two operations.
      if (replaced.length) await this.output.settle(replaced, "consumed");
      if (other.length) return other;
      const after = page.at(-1)?.sequence;
      if (page.length < INBOX_LIMIT || !after) break;
      if (this.lease.signal.aborted || this.stopping()) return [];
      page = await this.work.pending(this.session.id, { limit: INBOX_LIMIT, kind: "control", after });
    }
    return replies.size === waiting.size ? [...replies.values()] : [];
  }

  /** Stop the run now, and discard what was sent before the interrupt without reading it further. */
  private async supersedeWith(interrupt: InboxEntry, sequence: string): Promise<InboxEntry> {
    this.session.cancel();
    let after: string | undefined;
    for (;;) {
      const batch: readonly InboxEntry[] = await this.work.pending(this.session.id, { limit: INBOX_LIMIT, after });
      const older = batch.filter(e => e.sequence && BigInt(e.sequence) < BigInt(sequence));
      const discard = older.filter(e => e.event.type !== "external.wake" && !this.ledger.has(e.event));
      if (discard.length) await this.output.settle(discard.map(e => e.event), "discarded");
      if (older.length < INBOX_LIMIT) return interrupt;
      after = older.at(-1)!.sequence;
    }
  }
}
