import { HarnessConfigError, SessionDependencyMissingError, SessionPolicyViolationError } from "operon-agents";
import type { Harness, HarnessSession } from "operon-agents";
import { finishChild, reportChild, retireChild } from "./child-sessions.ts";
import { ManagedServerError } from "./errors.ts";
import { INBOX_LIMIT } from "./inbox.ts";
import type { InboxEntry } from "./inbox.ts";
import { settleInterrupt } from "./input-handler.ts";
import { discardInbox } from "./inbox-reader.ts";
import { isChildSession, spawnId } from "./internal-events.ts";
import type { ManagedSessionMetadata, ManagedSessionStore } from "./metadata.ts";
import { SessionReporter } from "./reports.ts";
import { SessionDriver } from "./session-driver.ts";
import type { SessionOpener } from "./session-opener.ts";
import type { ManagedTask } from "./tasks.ts";
import { failedTurn } from "./wire-events.ts";
import type { LeaseOutcome, OutputChannel } from "./worker-lease.ts";
import type { SessionWork, WorkLease } from "./work.ts";

/** What every execution on a worker shares. */
export interface ExecutionHost<TContext> {
  readonly harness: Harness<TContext>;
  readonly metadata: ManagedSessionStore;
  readonly work: SessionWork;
  readonly opener: SessionOpener<TContext>;
  readonly multiTenant: boolean;
  readonly inputPollIntervalMs: number;
  readonly maxAttempts: number;
  readonly stopping: () => boolean;
  readonly onError: (error: unknown, sessionId: string) => void;
}

/** The managed record behind a lease. A child runs on its root's, for the task it was given. */
interface Subject {
  readonly metadata: ManagedSessionMetadata;
  readonly task?: ManagedTask;
}

/** A rejected configuration, as opposed to an infrastructure failure worth retrying. */
function isRejection(error: unknown): error is Error {
  return error instanceof ManagedServerError && error.status >= 400 && error.status < 500 ||
    error instanceof HarnessConfigError || error instanceof SessionPolicyViolationError ||
    error instanceof SessionDependencyMissingError;
}

/** One session from claim to release: decide whether there is anything to run, open it, drive it,
 *  and pass on what it leaves behind. */
export class SessionExecution<TContext> {
  private readonly host: ExecutionHost<TContext>;
  private readonly lease: WorkLease;
  private readonly output: OutputChannel;
  private readonly reporter: SessionReporter;

  constructor(host: ExecutionHost<TContext>, lease: WorkLease, output: OutputChannel) {
    this.host = host;
    this.lease = lease;
    this.output = output;
    this.reporter = new SessionReporter(host.work, lease);
  }

  async run(): Promise<LeaseOutcome> {
    const { host, lease } = this;
    if (host.stopping()) return "handoff";
    const subject = await this.identify();
    if (!subject) return;
    const { metadata } = subject;
    if (metadata.archivedAt !== undefined || metadata.deletedAt !== undefined || lease.state === "terminated") return this.retire(subject);
    await this.reporter.resume();
    const initial = await host.work.pending(lease.sessionId, { limit: INBOX_LIMIT, kind: "ready" });
    if (await this.endedBeforeStart(subject, initial)) return;
    if ((lease.failures ?? 0) >= host.maxAttempts) {
      // Delivery can fail after a completed turn. Its idle is authoritative,
      // even when the retry budget was exhausted by the outbox itself.
      if (lease.report && !initial.length) {
        const latest = await host.work.latestStatus(lease.sessionId);
        if (latest?.type === "session.status_idle" && latest.stop_reason.type === "end_turn") {
          await this.reporter.settle([], !!lease.stopped);
          return latest.stop_reason.outcome === "failed" ? "failed" : "idle";
        }
      }
      if (await this.stopBeforeFailure()) return "idle";
      return this.giveUp(subject);
    }
    if (await this.nothingToRun(subject, initial)) {
      const status = await this.closeAbandonedStatus();
      await this.output.flush();
      await this.reporter.settle([], !!lease.stopped);
      return status ?? (lease.state === "queued" ? "idle" : undefined);
    }
    if (host.stopping()) return "handoff";
    let opened: { readonly session: HarnessSession<TContext>; readonly restored: boolean };
    try {
      opened = await host.opener.open(metadata, lease, subject.task);
    } catch (error) {
      if (!isRejection(error)) throw error;
      if (await this.stopBeforeFailure()) return "idle";
      await this.reject(error, initial, subject.task);
      await this.output.flush();
      await this.reporter.settle();
      return "failed";
    }
    return this.drive(opened.session, opened.restored, initial, subject.task);
  }

  private async stopBeforeFailure(): Promise<boolean> {
    const { host, lease } = this;
    const [stop] = await host.work.pending(lease.sessionId, { limit: 1, kind: "interrupt" });
    if (!stop) return false;
    await settleInterrupt(host.work, lease.sessionId, this.output, stop);
    await this.reporter.settle([], true);
    // A send after the stop may resolve a corrected configuration on the next claim.
    if ((await host.work.pending(lease.sessionId, { limit: 1, kind: "ready" })).length) {
      await host.work.wake(lease.sessionId);
    }
    return true;
  }

  private async identify(): Promise<Subject | undefined> {
    const { host, lease } = this;
    const { sessionId } = lease;
    let task: ManagedTask | undefined;
    if (isChildSession(sessionId)) {
      task = await host.work.tasks?.active(sessionId);
      if (!task) return;
    }
    const metadata = await host.metadata.get(task?.rootId ?? sessionId, { includeDeleted: true });
    if (metadata === undefined) {
      // A worker pointed at the wrong catalog must not consume a live queue's only wake.
      if (lease.state !== "terminated" && (lease.cursor !== undefined || (await host.work.pending(sessionId, { limit: 1 })).length)) {
        throw new Error("Managed session metadata not found for queued work");
      }
      return;
    }
    if (task && task.ownerKey !== (metadata.ownerKey ?? "")) throw new Error("Session not found");
    if (host.multiTenant && !metadata.ownerKey?.trim()) throw new Error("server profile: missing ownerKey");
    return { metadata, task };
  }

  /** The runtime sessions this owner may reach. */
  private sessions(ownerKey: string | undefined) {
    const { sessions } = this.host.harness;
    return ownerKey === undefined ? sessions : sessions.for(ownerKey);
  }

  /** A completion or refresh already in transit may still wake an archived root.
   * Settle accounting only. Never attach a runtime to a terminal session. */
  private async retire({ metadata, task }: Subject): Promise<undefined> {
    const { host: { work, metadata: store }, lease } = this;
    const { sessionId } = lease;
    const { ownerKey } = metadata;
    if (metadata.archivedAt === undefined && metadata.deletedAt === undefined) await store.archive(sessionId, { ownerKey });
    await work.refreshes?.schedule(sessionId, null, lease.fence);
    if (task) await retireChild(work, task, lease);
    else await work.tasks?.cancelRoot(sessionId, lease.fence);
    await discardInbox(work, lease);
    if (metadata.deletedAt !== undefined && !task) await this.softDelete(lease, ownerKey);
  }

  /** Delete the runtime session, children first. */
  private async softDelete(parent: WorkLease, ownerKey: string | undefined): Promise<void> {
    const { work } = this.host;
    const store = work.tasks;
    for (const child of await store?.childIds(parent.sessionId) ?? []) {
      const lease = await work.acquire(child);
      if (!lease) throw new Error("Waiting for child to release its session");
      try {
        const task = await store!.active(child);
        if (task) await retireChild(work, task, lease);
        await discardInbox(work, lease);
        await this.softDelete(lease, ownerKey);
      } finally { await lease.release(); }
    }
    const sessions = this.sessions(ownerKey);
    const summary = await sessions.summary(parent.sessionId);
    if (summary && summary.deletedAt === undefined) await sessions.delete(parent.sessionId, { lease: parent });
  }

  /** A child cancelled or expired before it ever ran reports that without being opened. */
  private async endedBeforeStart({ metadata, task }: Subject, initial: readonly InboxEntry[]): Promise<boolean> {
    if (!task || (!task.cancelled && task.deadline > Date.now())) return false;
    const { host: { work }, lease } = this;
    const { sessionId } = lease;
    if (await this.sessions(metadata.ownerKey).summary(sessionId)) return false;
    const stale = initial.filter(entry => entry.event.id === spawnId(task.taskId));
    if (stale.length) await work.settleInputs(sessionId, stale.map(entry => entry.event.id), "discarded", lease.fence);
    await finishChild(work, task, lease, "aborted", task.cancelled ? "Cancelled" : "Deadline exceeded");
    return true;
  }

  /** A duplicate delivery may have woken an already drained queue. */
  private async nothingToRun({ metadata, task }: Subject, initial: readonly InboxEntry[]): Promise<boolean> {
    const { host: { work }, lease } = this;
    if (initial.length > 0 || task || lease.retry) return false;
    if (lease.abandoned && (lease.cursor || await this.sessions(metadata.ownerKey).summary(lease.sessionId))) return false;
    return !(await work.tasks?.prepared(lease.sessionId))?.length;
  }

  /**
   * A session claimed with nothing to do was abandoned: its holder died, or let its lease lapse.
   * If that holder had told watchers the session was running, nobody ever told them it stopped.
   */
  private async closeAbandonedStatus(): Promise<"failed" | undefined> {
    const latest = await this.host.work.latestStatus(this.lease.sessionId);
    if (latest?.type !== "session.status_running") return;
    this.output.emitBatch(failedTurn(`${latest.id}_idle`, {
      type: "worker_lost", message: "the worker running this session stopped before the turn finished",
    }, `${latest.id}_lost`));
    return "failed";
  }

  /**
   * Whatever this session needs has failed, or killed its worker, too many times in a row. Holding
   * it once more would only repeat that, so it ends here without being opened. Everything already
   * sent goes down with it: a message left pending would bring the same work straight back.
   */
  private async giveUp({ task }: Subject): Promise<"failed"> {
    const { host, lease, output } = this;
    const { sessionId, failures } = lease;
    const message = `Gave up after ${failures} failed attempts in a row to run this session`;
    host.onError(new Error(message), sessionId);
    let after: string | undefined;
    for (;;) {
      const page: readonly InboxEntry[] = await host.work.pending(sessionId, { limit: INBOX_LIMIT, after, kind: "ready" });
      if (page.length) await output.settle(page.map(e => e.event), "failed");
      after = page.at(-1)?.sequence;
      if (page.length < INBOX_LIMIT || !after) break;
    }
    output.emitBatch(failedTurn(`sevt_${crypto.randomUUID()}`, { type: "retries_exhausted", message }));
    await output.flush();
    if (task) await finishChild(host.work, task, lease, "error", message);
    await this.reporter.settle();
    return "failed";
  }

  /** Retrying the same rejected configuration cannot make the input runnable.
   * Only fail this batch. Later sends may resolve a corrected configuration. */
  private async reject(error: Error, initial: readonly InboxEntry[], task: ManagedTask | undefined): Promise<void> {
    const { host, lease, output } = this;
    host.onError(error, lease.sessionId);
    output.error(error.message);
    await output.flush();
    if (initial.length) await output.settle(initial.map(e => e.event), "failed");
    output.emit({ type: "session.status_idle", id: "sevt_" + crypto.randomUUID(), processed_at: null,
      stop_reason: { type: "end_turn", outcome: "failed", error: { type: "execution_error", message: error.message } } });
    if (initial.length === INBOX_LIMIT) await host.work.wake(lease.sessionId);
    if (task) await finishChild(host.work, task, lease, "error", "Child configuration rejected");
  }

  private async drive(session: HarnessSession<TContext>, restored: boolean, initial: readonly InboxEntry[], task: ManagedTask | undefined): Promise<LeaseOutcome> {
    const { host, lease } = this;
    const cancel = (): void => session.cancel();
    lease.signal.addEventListener("abort", cancel, { once: true });
    try {
      const result = await new SessionDriver(session, lease, host.work, this.output, {
        initial, task, reporter: this.reporter, recover: restored, pollIntervalMs: host.inputPollIntervalMs, stopping: host.stopping,
      }).drive();
      if (result === "handoff" || host.stopping() || lease.signal.aborted) return "handoff";
      // Once drained, finish routing under this lease even if stop() starts mid-commit.
      if (!task && !lease.signal.aborted) await this.scheduleRefresh(session, initial);
      if (task && !lease.signal.aborted) await reportChild(host.work, task, lease, session, result);
      return result.state;
    } finally {
      lease.signal.removeEventListener("abort", cancel);
      await session.close();
    }
  }

  /** Ask to be woken when remote work this session still has is due for a look, or clear that. */
  private async scheduleRefresh(session: HarnessSession<TContext>, initial: readonly InboxEntry[]): Promise<void> {
    const { refreshes } = this.host.work;
    if (!refreshes) return;
    const active = session.background?.list(true) ?? [];
    if (!active.length && !initial.some(e => e.event.type === "external.wake")) return;
    const delays = active.flatMap(job => job.kind === "mcp" && job.remoteTaskId && !session.mcp?.tasks.pendingInput(job.taskId)
      ? [job.pollIntervalMs ?? 5000] : job.kind === "process" && job.process ? [5000] : []);
    await refreshes.schedule(session.id, delays.length ? Date.now() + Math.max(1000, Math.min(...delays)) : null, this.lease.fence);
  }
}
