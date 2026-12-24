/**
 * The execution half: claims sessions, pulls what was sent to them, and drives the Harness.
 *
 * A worker is not part of the API surface and nothing calls into it. It claims from the work
 * table (`SessionWork`) and everything it does with a session happens under that session's
 * lease. The API layer holds no reference to a worker — not even when both run in one process —
 * which is what lets any node run any session.
 *
 * ## Pull, both ways in
 *
 *  1. An idle worker's claim loop asks the table for one woken session, runs it, asks again;
 *     when there is none, it waits `claimIntervalMs`.
 *  2. A worker holding a session polls that session's inbox every `inputPollIntervalMs`, while
 *     the agent runs, and hands what it finds to the Harness through its public interface:
 *     `steerTo` for a message (the Harness takes it at the running turn's next step boundary,
 *     or wakes an idle session with it), `cancel` for an interrupt, `respond` for an answer.
 *
 * Nothing is pushed to a worker. Output goes the other way: translated to managed events
 * (`wire-events.ts`), recorded in the history under the lease, then broadcast.
 *
 * ## What "processed" means
 *
 * See `inbox.ts`. In short, a message is processed once it is in the conversation, so a worker
 * that dies after pulling it — or after handing it to the Harness, which queues it in memory —
 * leaves it pending, and the next holder delivers it again. A worker that dies after the
 * conversation took it, but before marking it, is the case `recoverDelivered` exists for: the
 * next holder finds the message in the transcript, marks it, and continues the run instead of
 * delivering it twice.
 *
 * A turn the dead worker left open is closed by the Harness itself before its next run.
 */

import { HarnessConfigError, type Harness } from "operon-agents";
import type { EventBroadcaster } from "./broadcast.ts";
import type { ManagedSessionStore } from "./metadata.ts";
import { DefaultAgentRegistry, type ManagedAgentRegistry, type ManagedEnvironmentRegistry } from "./registries.ts";
import { SessionExecution, type ExecutionHost } from "./session-execution.ts";
import { SessionOpener } from "./session-opener.ts";
import type { ManagedTaskLimits } from "./tasks.ts";
import { runUnderLease } from "./worker-lease.ts";
import { restoreWake, type SessionWork, type WorkLease } from "./work.ts";
import { WorkRepair } from "./work-repair.ts";

export interface SessionWorkerOptions<TContext = unknown> {
  readonly harness: Harness<TContext>;
  readonly metadataStore: ManagedSessionStore;
  readonly environments: ManagedEnvironmentRegistry;
  readonly agents?: ManagedAgentRegistry<TContext>;
  /** The work table. MUST be the same one the service appends through, or nothing is ever claimed. */
  readonly work: SessionWork;
  /** SQL work tables default to distributed. Use single-process only when all claims
   * share one local runtime repository. Independent of the tenant profile. */
  readonly deployment?: "single-process" | "distributed";
  readonly defaultAgentId?: string;
  /** Heartbeat period while holding a session. MUST be comfortably below the table's TTL. Default 2s. */
  readonly renewIntervalMs?: number;
  /**
   * How often a held session's inbox is pulled. The latency bound for a message or interrupt
   * to reach a running agent. Default 500ms.
   */
  readonly inputPollIntervalMs?: number;
  /** How long the claim loop waits after finding nothing. Default 1s. */
  readonly claimIntervalMs?: number;
  /** How many sessions this worker may hold at once. Default 16. */
  readonly concurrency?: number;
  /**
   * How many holds in a row may fail, or die with their worker, before the session is given up:
   * its pending inputs settle as `failed` and the turn ends with outcome `failed`. The next
   * message starts over. MUST be the same on every worker. Default 10, some minutes of outage.
   */
  readonly maxAttempts?: number;
  readonly taskLimits?: ManagedTaskLimits;
  /** Where to publish this worker's sessions' events for live subscribers. */
  readonly broadcaster?: EventBroadcaster;
  /**
   * A run that threw — the environment would not resolve, the store was unreachable. Pending inputs
   * are rescheduled with backoff on the built-in work tables, up to `maxAttempts`. Default: `console.error`.
   */
  readonly onError?: (error: unknown, sessionId: string) => void;
  /**
   * Who this worker's sessions belong to. `"multi-tenant"` (the default) refuses what would leak
   * across tenants or run outside the sandbox: a fallback to a local environment, a harness
   * holding process-wide MCP connections or an OAuth service, MCP over stdio, a token read from
   * the process environment. `"single-tenant"` lifts all of that for a self-hosted, single-user
   * deployment, and says so once at construction. See Worker isolation in the package README.
   */
  readonly profile?: "multi-tenant" | "single-tenant";
}

export class SessionWorker<TContext = unknown> {
  private readonly host: ExecutionHost<TContext>;
  private readonly work: SessionWork;
  private readonly repair: WorkRepair;
  private readonly renewIntervalMs: number;
  private readonly claimIntervalMs: number;
  private readonly concurrency: number;
  private readonly distributed: boolean;
  private readonly broadcaster: EventBroadcaster | undefined;
  private readonly onError: (error: unknown, sessionId: string) => void;
  private readonly running = new Map<string, Promise<void>>();
  /** Counts what may have created work, so a claim that raced it is not followed by a pause. */
  private workGeneration = 0;
  private startup?: Promise<void>;
  private loop?: Promise<void>;
  private claiming = false;
  private stopping = false;
  private interruptPause: (() => void) | undefined;

  constructor(options: SessionWorkerOptions<TContext>) {
    const { harness, work, taskLimits = {} } = options;
    this.work = work;
    this.distributed = options.deployment === undefined ? work.distributed === true : options.deployment === "distributed";
    this.renewIntervalMs = options.renewIntervalMs ?? 2_000;
    this.claimIntervalMs = options.claimIntervalMs ?? 1_000;
    this.concurrency = options.concurrency ?? 16;
    const inputPollIntervalMs = options.inputPollIntervalMs ?? 500;
    const maxAttempts = options.maxAttempts ?? 10;
    for (const n of [maxAttempts, this.concurrency, this.claimIntervalMs, this.renewIntervalMs, inputPollIntervalMs, ...Object.values(taskLimits)]) {
      if (!Number.isSafeInteger(n) || n <= 0) throw new Error("Worker limits must be positive integers");
    }
    this.broadcaster = options.broadcaster;
    this.onError = options.onError ?? ((error, sessionId) => { console.error(`session ${sessionId}:`, error); });
    const multiTenant = options.profile !== "single-tenant";
    this.host = {
      harness, work, multiTenant, inputPollIntervalMs, maxAttempts,
      metadata: options.metadataStore,
      opener: new SessionOpener<TContext>({
        harness, work, taskLimits, multiTenant,
        environments: options.environments,
        agents: options.agents ?? new DefaultAgentRegistry(options.defaultAgentId ?? "default"),
      }),
      stopping: () => this.stopping,
      onError: this.onError,
    };
    this.repair = new WorkRepair({
      work, active: () => this.claiming, onDelivered: () => this.notifyWork(), onError: this.onError,
    });
  }

  /** Resolve once the deployment has been checked, before accepting work. */
  start(): Promise<void> {
    if (this.stopping) return Promise.reject(new Error("Cannot restart a stopped worker"));
    if (this.startup) return this.startup;
    this.startup = this.begin();
    // Existing fire-and-forget callers still see startup errors through their reporter.
    void this.startup.catch(error => this.onError(error, "(startup)"));
    return this.startup;
  }

  private async begin(): Promise<void> {
    if (this.distributed) {
      if (this.work.distributed !== true) throw new HarnessConfigError("Distributed workers need a shared work table");
      if (!await this.host.opener.distributed()) {
        throw new HarnessConfigError('Distributed workers need a shared, fenced session repository. Use PgSessionRepository or RedisSessionRepository, or select deployment: "single-process" for a single local worker host.');
      }
      if (this.host.metadata.distributed !== true) {
        throw new HarnessConfigError("Distributed workers need a shared managed session store. Use PgManagedSessionStore or MysqlManagedSessionStore.");
      }
    }
    if (this.stopping) return;
    this.claiming = true;
    this.loop = this.claimLoop();
  }

  /**
   * Stop claiming, end every run, release every lease. Runs are ended by closing the harness
   * (which aborts their turns), so the leases come back promptly and another node can take the
   * sessions over without waiting out a TTL. Their unprocessed inputs stay pending.
   */
  async stop(): Promise<void> {
    this.claiming = false;
    this.stopping = true;
    this.interruptPause?.();
    await this.startup?.catch(() => {});
    await this.loop;
    await this.host.harness.close();
    await Promise.allSettled([...this.running.values(), this.repair.settled()]);
  }

  /** A completed turn or a repair can create work while an empty claim is in flight. */
  private notifyWork(): void {
    this.workGeneration++;
    this.interruptPause?.();
  }

  private async claimLoop(): Promise<void> {
    while (this.claiming) {
      this.repair.tick(Date.now());
      const generation = this.workGeneration;
      const lease = this.running.size < this.concurrency
        ? await this.work.claim().catch((error: unknown) => { this.onError(error, "(claim)"); return undefined; })
        : undefined;
      if (!this.claiming) {
        if (lease) {
          try { await restoreWake(this.work, lease); }
          catch (error) { this.onError(error, lease.sessionId); }
          finally { await lease.release().catch(error => this.onError(error, lease.sessionId)); }
        }
        return;
      }
      if (lease !== undefined) {
        const done = this.run(lease).finally(() => {
          if (this.running.get(lease.sessionId) === done) this.running.delete(lease.sessionId);
          this.notifyWork();
        });
        this.running.set(lease.sessionId, done);
        continue;
      }
      if (this.workGeneration !== generation) continue;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => { this.interruptPause = undefined; resolve(); }, this.claimIntervalMs);
        timer.unref?.();
        this.interruptPause = () => { clearTimeout(timer); this.interruptPause = undefined; resolve(); };
      });
    }
  }

  /** Everything that happens under one lease, from claim to release. Never rejects. */
  private run(lease: WorkLease): Promise<void> {
    // A previous holder of this session in this process may still be winding down.
    const previous = this.running.get(lease.sessionId);
    return runUnderLease(lease, this.work, this.broadcaster, this.renewIntervalMs, this.onError, async (output) => {
      await previous;
      return new SessionExecution(this.host, lease, output).run();
    });
  }
}
