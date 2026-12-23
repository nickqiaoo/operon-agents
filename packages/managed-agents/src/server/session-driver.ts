import type { HarnessSession } from "operon-agents";
import { type InboxEntry } from "./inbox.ts";
import { discardInbox, InboxReader } from "./inbox-reader.ts";
import { InputHandler } from "./input-handler.ts";
import { InputLedger } from "./input-ledger.ts";
import { recoverSession } from "./recovery.ts";
import { waitId, type ManagedTask } from "./tasks.ts";
import { TurnOutput } from "./turn-output.ts";
import { Wakeup } from "./wakeup.ts";
import { blockingEvent, blockingEventId } from "./wire-events.ts";
import type { OutputChannel } from "./worker-lease.ts";
import type { RestingState, SessionWork, WorkLease } from "./work.ts";

export interface Drained {
  readonly state: RestingState | undefined;
  readonly failure?: string;
  readonly abortReason?: string;
}

interface DriverOptions {
  readonly initial: readonly InboxEntry[];
  readonly task?: ManagedTask;
  readonly pollIntervalMs: number;
  readonly stopping: () => boolean;
  readonly recover: boolean;
}

/**
 * One session under one lease: pull the inbox (`inbox-reader.ts`), hand it to the Harness
 * (`input-handler.ts`), tell clients what happened (`turn-output.ts`), and stop once there is
 * nothing left this holder can act on.
 */
export class SessionDriver<TContext> {
  private readonly session: HarnessSession<TContext>;
  private readonly lease: WorkLease;
  private readonly work: SessionWork;
  private readonly output: OutputChannel;
  private readonly options: DriverOptions;
  private readonly wake = new Wakeup();
  private readonly ledger: InputLedger;
  private readonly reader: InboxReader;
  private readonly turns: TurnOutput;
  private readonly inputs: InputHandler;
  private idleWait?: Promise<void>;

  constructor(session: HarnessSession<TContext>, lease: WorkLease, work: SessionWork, output: OutputChannel, options: DriverOptions) {
    this.session = session;
    this.lease = lease;
    this.work = work;
    this.output = output;
    this.options = options;
    const { wake } = this;
    const ledger = this.ledger = new InputLedger(output, () => {
      session.cancel();
      wake.raise();
    });
    this.reader = new InboxReader(session, lease, work, output, ledger, options.stopping);
    const turns = this.turns = new TurnOutput(session, work, output, ledger, () => this.inputs.settleAnswers());
    this.inputs = new InputHandler({
      session, lease, work, output, ledger, turns, wake,
      // Restoring tasks already reads their current state once. Only notifications
      // accepted after this snapshot may require a second read.
      initialWakes: new Set(options.initial.filter(e => e.event.type === "external.wake").map(e => e.event.id)),
    });
  }

  async drive(): Promise<Drained | "handoff"> {
    if (this.done()) return "handoff";
    const { session } = this;
    const resume = await this.takeOver();
    const unsubscribe = session.onEvent(event => this.turns.observe(event, session.core.committedSequence(event.eventId)));
    const poll = setInterval(() => this.wake.raise(), this.options.pollIntervalMs);
    poll.unref?.();
    try {
      if (session.background?.remoteOnly) await session.background.reconcile();
      if (resume) await this.continueTurn();
      while (!this.done()) {
        this.wake.take();
        const ended = await this.endTask();
        if (ended) return ended;
        const page = await this.reader.pull();
        await this.inputs.apply(page);
        this.reader.advance(page);
        // Exactly one idle waiter per running turn, even over many poll ticks.
        if (this.running() || this.inputs.resuming) {
          this.waitForIdle();
          await this.wake.wait();
          continue;
        }
        await this.settled();
        if (this.done() || this.running()) continue;
        this.reader.rewind();
        if (await this.occupied()) {
          await this.wake.wait();
          continue;
        }
        const drained = await this.release();
        if (drained) return drained;
      }
      return "handoff";
    } finally {
      clearInterval(poll);
      unsubscribe();
      await this.inputs.resuming;
      await this.output.flush();
    }
  }

  private done(): boolean { return this.lease.signal.aborted || this.options.stopping(); }
  private running(): boolean { return this.session.status.state === "running"; }

  /** Bring the output up to what the journal already holds, and repeat an open question. True when
   *  a delivered input still needs its answer, and the session is not paused on one. */
  private async takeOver(): Promise<boolean> {
    const { session, lease, turns, ledger } = this;
    const paused = await session.pendingInterruptions();
    const store = session.core.store;
    const unfinished = this.options.recover && store !== undefined && await recoverSession({
      lease, work: this.work, store,
      translator: turns.translator, output: this.output, inFlight: ledger.inFlight,
      observe: (event, cursor, replayed) => turns.observe(event, cursor, replayed),
      ack: (event, outcome) => ledger.ack([event], outcome),
    }, this.options.initial);
    turns.translator.seed(paused);
    if ((lease.retry || lease.abandoned) && paused.length) {
      const prompts = paused.filter(item => !waitId(item)).map(item => blockingEvent(item, blockingEventId(item)));
      if (prompts.length) await turns.publishRequests(prompts);
    }
    return unfinished && !paused.length;
  }

  /** Run the unfinished turn again, unless a newer input is about to. */
  private async continueTurn(): Promise<void> {
    if (this.done() || (await this.work.pending(this.session.id, { limit: 1 })).length) return;
    this.output.emit({ type: "session.status_rescheduled", id: `sevt_resched_${crypto.randomUUID().replaceAll("-", "")}`, processed_at: null });
    void this.session.prompt([]).catch(() => undefined);
  }

  /** A child whose deadline passed, or that its parent cancelled, stops here. */
  private async endTask(): Promise<Drained | undefined> {
    const { task } = this.options;
    if (!task) return undefined;
    // Cancelled and late at once is a cancellation, as for a child that never started.
    const cancelled = await this.work.tasks!.cancelled(task.taskId);
    if (!cancelled && Date.now() < task.deadline) return undefined;
    this.session.cancel();
    await this.settled();
    await this.inputs.cancelWaiting();
    await discardInbox(this.work, this.lease);
    // The turn just stopped reports itself as cancelled, whatever stopped it.
    return { state: this.turns.restingState(), abortReason: cancelled ? "Cancelled" : "Deadline exceeded" };
  }

  /** No turn runs, but the session cannot be let go yet. */
  private async occupied(): Promise<boolean> {
    const { session, ledger } = this;
    const { refreshes } = this.inputs;
    // A message still in flight that is no longer queued never reached the conversation: the run
    // that would have taken it failed, and said so on the stream. It is processed all the same.
    // One still queued is about to start a run; look again shortly.
    if (ledger.inFlight.size > 0) {
      if (session.status.hasQueuedMessages) return true;
      ledger.abandonInFlight("failed");
    }
    // A resident subscription or an unrelated long command must not block a wake's ack.
    if (refreshes.length && !session.background?.refreshing) ledger.ack(refreshes.splice(0));
    await this.output.flush();
    // Background work finishing starts a turn of its own; keep the session while it runs.
    if (!refreshes.length && !session.background?.holdsSession()) return false;
    // A local background job may keep this session resident for a long time.
    await this.output.settleResidentTurn();
    return true;
  }

  /** The final look: clear the wake first, so a send landing after this read wakes the row for the
   *  next claim instead of being stranded by our release. Undefined when there is more to do. */
  private async release(): Promise<Drained | undefined> {
    const { session, turns } = this;
    await this.lease.clearWake();
    if ((await this.reader.pull()).entries.some(entry => !this.ledger.has(entry.event))) return undefined;
    // A settle can land during that final look: its notice is queued and its wake run is
    // starting. Release now and the run speaks to an unsubscribed session — its answer is
    // journaled but never told. Hold while a run is in flight or a notice waits for one;
    // an interrupted session still releases, its answer comes through the table.
    const { state, hasQueuedMessages } = session.status;
    if (session.background?.holdsSession() || state === "running" || (state === "idle" && hasQueuedMessages)) {
      await this.wake.wait();
      return undefined;
    }
    await turns.publishResting();
    const { failure, abortReason } = turns;
    if (failure) return { state: "failed", failure, abortReason };
    const pending = state === "interrupted" ? await session.pendingInterruptions() : undefined;
    return { state: turns.restingState(pending) ?? "idle", abortReason };
  }

  private waitForIdle(): void {
    this.idleWait ??= this.session.whenIdle().then(() => this.inputs.resuming).finally(() => {
      this.idleWait = undefined;
      this.wake.raise();
    });
  }

  /** No run in flight and no resume pending. */
  private async settled(): Promise<void> {
    await this.session.whenIdle();
    await this.inputs.resuming;
    // A reason the runtime reports after the run (a failed wake run) arrives on a later tick.
    await new Promise((resolve) => setImmediate(resolve));
    await this.turns.flush();
  }
}
