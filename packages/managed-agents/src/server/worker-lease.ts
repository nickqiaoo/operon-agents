import { randomUUID } from "node:crypto";
import { isManagedPreviewEvent, type ManagedEventResource, type ManagedInputResource, type ManagedStopReason, type ManagedStreamEvent } from "../protocol/types.ts";
import type { EventBroadcaster } from "./broadcast.ts";
import { isStatusEvent, WorkLeaseLostError, type InputOutcome, type RestingState, type SessionWork, type WorkLease } from "./work.ts";

/** Undefined leaves the existing durable state intact (e.g. a retired child).
 * Only a handoff asks the next holder to resume this execution. It is no failure: a deploy
 * that stops a worker mid-turn must not use up the session's attempts. */
export type LeaseOutcome = RestingState | "handoff" | undefined;

type Report = (error: unknown, id: string) => void;

/** The heartbeat covers the last commit too. An infrastructure failure never
 * acknowledges an input or replays a tool here. Resume from the durable inbox. */
export async function runUnderLease(
  lease: WorkLease, work: SessionWork, broadcaster: EventBroadcaster | undefined,
  interval: number, report: Report, execute: (output: OutputChannel) => Promise<LeaseOutcome>,
): Promise<void> {
  const { sessionId: id } = lease;
  let renewing = false;
  const heartbeat = setInterval(() => {
    if (lease.signal.aborted) return;
    // Check the deadline even if the preceding renewal is still blocked on I/O.
    try { lease.assertCurrent(); } catch { return; }
    if (renewing) return;
    renewing = true;
    void lease.renew().catch(error => report(error, id)).finally(() => { renewing = false; });
  }, interval);
  heartbeat.unref?.();
  const output = new OutputChannel(work, broadcaster, lease, report);
  let outcome: LeaseOutcome;
  let failed = false;
  try {
    // A graceful stop can interrupt the driver after claim cleared the wake.
    // Give the next holder the same recovery path as a retry, without reporting a failure.
    outcome = await execute(output);
    await output.flush();
  } catch (error) {
    if (lease.signal.aborted || error instanceof WorkLeaseLostError) return;
    failed = true;
    report(error, id);
    output.error(error instanceof Error ? error.message : String(error));
    await output.flush().catch(cause => { if (cause !== error) report(cause, id); });
  } finally {
    clearInterval(heartbeat);
    try {
      if (lease.signal.aborted) await lease.release();
      else if (failed || outcome === "handoff") await lease.reschedule(failed ? "failure" : "handoff");
      else {
        await lease.release(outcome);
        output.publishReleasedIdle();
      }
    } catch (error) { report(error, id); }
  }
}

/** Commit a translated group as a unit, then publish in the same order. A failed
 * commit poisons the chain so a later idle cannot overtake a missing request. */
export class OutputChannel {
  /** The wire reason survives publication of an intermediate idle. */
  private stopReason?: ManagedStopReason["type"];
  get lastStopReason(): ManagedStopReason["type"] | undefined { return this.stopReason; }

  private chain: Promise<void> = Promise.resolve();
  private readonly work: SessionWork;
  private readonly broadcaster?: EventBroadcaster;
  private readonly lease: WorkLease;
  private readonly report: Report;

  constructor(work: SessionWork, broadcaster: EventBroadcaster | undefined, lease: WorkLease, report: Report) {
    this.work = work;
    this.broadcaster = broadcaster;
    this.lease = lease;
    this.report = report;
  }

  private enqueue(fn: () => void | Promise<void>) {
    this.chain = this.chain.then(fn);
    // Producers are synchronous event listeners. The consumer awaits the original
    // promise at each idle boundary and before releasing the lease.
    void this.chain.catch(() => {});
    return this.chain;
  }

  /** Both writes are fenced and idempotent. A disconnect may follow a successful commit. */
  private async commit(write: () => Promise<void>) {
    try { await write(); }
    catch (error) {
      if (this.lease.signal.aborted || error instanceof WorkLeaseLostError) throw error;
      this.report(error, this.lease.sessionId);
      await write();
    }
  }

  // Persist the whole batch before broadcasting. Defer just its terminal notification
  // until the lease is released, so run() can be followed immediately by archive/delete.
  private idle?: ManagedStreamEvent;

  publishReleasedIdle(): void {
    const idle = this.idle;
    this.idle = undefined;
    if (idle) this.broadcast(idle);
  }

  /** A resident background job or the next turn keeps this lease. Advance
   * the same durable boundary as release before notifying subscribers. */
  private async settleIdle(): Promise<void> {
    if (!this.idle || this.lease.signal.aborted) return;
    await this.commit(() => this.lease.settleOutput());
    this.publishReleasedIdle();
  }

  settleResidentTurn(): Promise<void> {
    return this.enqueue(() => this.settleIdle());
  }

  private publish(event: ManagedStreamEvent): void {
    if (this.lease.signal.aborted) return;
    if (event.type === "session.status_idle") this.idle = event;
    else this.broadcast(event);
  }

  private broadcast(event: ManagedStreamEvent): void {
    try { this.broadcaster?.publish(this.lease.sessionId, event); }
    catch (error) { this.report(error, this.lease.sessionId); }
  }

  emit(event: ManagedStreamEvent): void { this.emitBatch([event]); }

  /** Tell clients that something failed. The session may still go on. */
  error(message: string): void {
    this.emit({ type: "session.error", id: "sevt_err_" + randomUUID().replaceAll("-", ""), processed_at: null,
      error: { type: "execution_error", message } });
  }

  requestInput(requests: readonly ManagedEventResource[], id: string, cursor?: string): void {
    this.emitBatch([...requests, { type: "session.status_idle", id, processed_at: null,
      stop_reason: { type: "requires_action", event_ids: requests.map(r => r.id) } }], cursor);
  }

  emitBatch(batch: readonly ManagedStreamEvent[], cursor?: string): void {
    if (!batch.length) return;
    const events = batch.filter((event): event is ManagedEventResource => !isManagedPreviewEvent(event));
    if (!events.length && !this.broadcaster) return;
    for (const event of events) {
      if (isStatusEvent(event)) this.stopReason = event.type === "session.status_idle" ? event.stop_reason.type : undefined;
    }
    this.enqueue(async () => {
      if (this.idle) await this.settleIdle();
      if (events.length) {
        const { sessionId, fence } = this.lease;
        await this.commit(() => this.work.recordOutput(sessionId, events, fence, cursor));
      }
      const at = new Date().toISOString();
      for (const event of batch) this.publish(isManagedPreviewEvent(event) ? event : { ...event, processed_at: at });
    });
  }

  /** Reserve this position synchronously, before subsequent output can overtake a slow ACK. */
  settle(events: readonly ManagedInputResource[], outcome: InputOutcome, ready?: Promise<void>): Promise<void> {
    return this.enqueue(async () => {
      if (ready) await ready;
      const ids = events.map(event => event.id);
      await this.commit(() => this.work.settleInputs(this.lease.sessionId, ids, outcome, this.lease.fence));
      if (!this.broadcaster) return;
      const at = new Date().toISOString();
      for (const event of events) this.publish({ ...event, processed_at: at, disposition: outcome });
    });
  }

  flush(): Promise<void> { return this.chain; }
}
