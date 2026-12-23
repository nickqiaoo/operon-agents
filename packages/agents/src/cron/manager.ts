import { randomUUID } from "node:crypto";
import { SYSTEM_CLOCKS, type ClockSources } from "./clock.ts";
import type { JitterConfig } from "./jitter.ts";
import type { CronPersistence } from "./persist.ts";
import { SessionCronStore, type SessionCronTaskInit } from "./session-store.ts";
import { createCronScheduler, type CronScheduler } from "./scheduler.ts";
import type { CronTask } from "./types.ts";

const STALE_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;

export interface CronManagerOptions {
  readonly clocks?: ClockSources;
  readonly pollIntervalMs?: number | null;
  readonly jitter?: JitterConfig;
  readonly noStale?: boolean;
  readonly isKilled?: () => boolean;
}

/** The harness acknowledges delivery asynchronously. A standalone scheduler may steer directly. */
export interface CronManagerRuntime {
  /** An immediate acknowledgment advances the cursor. Durable jobs confirm via the journal. */
  readonly deliver?: (task: CronTask, metadata: Readonly<Record<string, string | number | boolean>>, through: number) => Promise<boolean>;
  readonly warn?: (message: string) => void;
  /** Deliver a fired task's prompt. `metadata` becomes the `<extension-message>` attributes.
   *  Returns whether the message was buffered (no run woke for it), or undefined if delivery
   *  was impossible. */
  readonly steer?: (prompt: string, metadata: Readonly<Record<string, string | number | boolean>>) => { readonly buffered: boolean } | undefined;
  /** Ephemeral stream signal (e.g. "cron.fired"). */
  readonly emit?: (name: string, data: Record<string, unknown>) => void;
  /** Whether the session currently has no run in flight (scheduler poll gating). */
  readonly isIdle?: () => boolean;
  readonly persistence?: CronPersistence;
}

/** The tool surface is restricted to the current session's jobs. */
export type CronOperations = Pick<CronManager, "clocks" | "addTask" | "removeTasks" | "getNextFireForTask" | "isStale" | "flushPersist"> & {
  readonly store: Pick<SessionCronStore, "list">;
};

export class CronManager {
  readonly store: SessionCronStore;
  readonly clocks: ClockSources;

  private readonly scheduler: CronScheduler;
  private readonly noStale: boolean;
  private started = false;

  private runtime: CronManagerRuntime = {};
  private persistQueue: Promise<void> = Promise.resolve();

  constructor(options: CronManagerOptions = {}) {
    this.store = new SessionCronStore();
    this.clocks = options.clocks ?? SYSTEM_CLOCKS;
    this.noStale = options.noStale ?? false;
    this.scheduler = createCronScheduler({
      clocks: this.clocks,
      source: () => this.store.list(),
      isIdle: () => this.runtime.isIdle?.() ?? true,
      ...(options.isKilled !== undefined ? { isKilled: options.isKilled } : {}),
      onFire: (task, ctx) => this.handleFire(task, ctx),
      removeOneShot: (id) => {
        this.removeTasks([id]);
      },
      onAdvanceCursor: (id, lastFiredAt) => this.advanceCursor(id, lastFiredAt),
      ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
      ...(options.jitter !== undefined ? { jitter: options.jitter } : {}),
    });
  }

  attach(runtime: CronManagerRuntime): void {
    this.runtime = runtime;
  }

  addTask(init: SessionCronTaskInit): CronTask {
    const task = this.store.add(init, this.clocks.wallNow());
    this.persistSnapshot();
    return task;
  }

  forSession(sessionId: string): CronOperations {
    const owns = (id: string) => this.store.get(id)?.sessionId === sessionId;
    return {
      clocks: this.clocks,
      store: { list: () => this.store.list().filter(task => task.sessionId === sessionId) },
      addTask: init => this.addTask({ ...init, sessionId }),
      removeTasks: ids => this.removeTasks(ids.filter(owns)),
      isStale: task => this.isStale(task),
      flushPersist: () => this.flushPersist(),
      getNextFireForTask: id => owns(id) ? this.getNextFireForTask(id) : null,
    };
  }

  async importTasks(sessionId: string, tasks: readonly CronTask[]): Promise<void> {
    for (const task of tasks) {
      const existing = this.store.get(task.id);
      if (!existing) this.store.adopt({ ...task, sessionId });
      else if (existing.sessionId !== sessionId) this.addTask({ cron: task.cron, prompt: task.prompt, recurring: task.recurring, sessionId });
    }
    this.persistSnapshot();
    await this.flushPersist();
  }

  removeTasks(ids: readonly string[]): readonly string[] {
    const removed = this.store.remove(ids);
    for (const id of removed) this.scheduler.forget(id);
    if (removed.length > 0) this.persistSnapshot();
    return removed;
  }

  private advanceCursor(id: string, lastFiredAt: number): void {
    const updated = this.store.markFired(id, lastFiredAt);
    if (updated === undefined) return;
    this.persistSnapshot();
  }

  async loadPersisted(): Promise<void> {
    if (this.runtime.persistence === undefined) return;
    const tasks = await this.runtime.persistence.load();
    this.store.clear();
    for (const task of tasks) this.store.adopt(task);
  }

  // The registry is one state value written whole, so every mutation enqueues a save of the
  // list as of that mutation; the chain serializes writes and the last one wins.
  private persistSnapshot(): void {
    const persistence = this.runtime.persistence;
    if (persistence === undefined) return;
    const tasks = [...this.store.list()];
    this.persistQueue = this.persistQueue.catch(() => {}).then(() => persistence.save(tasks));
    void this.persistQueue.catch(error => this.runtime.warn?.(`Could not save cron tasks: ${error}`));
  }

  async flushPersist(): Promise<void> {
    await this.persistQueue;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.scheduler.start();
  }

  async stop(): Promise<void> {
    await this.scheduler.stop();
    await this.flushPersist();
    this.started = false;
  }

  tick(): void {
    this.scheduler.tick();
  }

  getNextFireTime(): number | null {
    return this.scheduler.getNextFireTime();
  }

  getNextFireForTask(taskId: string): number | null {
    return this.scheduler.getNextFireForTask(taskId);
  }

  isStale(task: CronTask): boolean {
    if (this.noStale) return false;
    if (task.recurring === false) return false;
    const age = this.clocks.wallNow() - task.createdAt;
    return Number.isFinite(age) && age >= STALE_THRESHOLD_MS;
  }

  /** Save the delivery identity before touching the session journal. Retrying a failed
   * save must pass this barrier again, even if the task already has an in-memory id. */
  async reserve(task: CronTask, through: number): Promise<CronTask | undefined> {
    if (this.store.get(task.id) !== task) return undefined;
    const next = task.pending ? task : {
      ...task, pending: { id: "cron_" + randomUUID(), through, stale: this.isStale(task) },
    };
    this.store.adopt(next);
    this.persistSnapshot();
    await this.flushPersist();
    return this.store.get(task.id) === next ? next : undefined;
  }

  confirm(task: CronTask): void {
    if (!task.pending || this.store.get(task.id) !== task) return;
    if (task.recurring === false || task.pending.stale) this.removeTasks([task.id]);
    else {
      this.advanceCursor(task.id, task.pending.through);
      this.scheduler.forget(task.id);
    }
  }

  private handleFire(task: CronTask, ctx: { readonly coalescedCount: number; readonly through: number }): void | boolean | Promise<boolean> {
    const stale = this.isStale(task);
    const recurring = task.recurring !== false;
    const metadata = {
      jobId: task.id,
      cron: task.cron,
      recurring,
      coalescedCount: ctx.coalescedCount,
      stale,
    };
    if (this.runtime.deliver) {
      return this.runtime.deliver(task, metadata, ctx.through).then(accepted => {
        if (!accepted || this.store.get(task.id) !== task) return false;
        if (stale) this.removeTasks([task.id]);
        return !stale;
      });
    }
    const receipt = this.runtime.steer?.(task.prompt, metadata);
    if (!receipt) return false;
    this.runtime.emit?.("cron.fired", {
      jobId: task.id,
      cron: task.cron,
      recurring,
      coalescedCount: ctx.coalescedCount,
      stale,
      prompt: task.prompt,
      buffered: receipt.buffered,
    });

    // 7-day auto-expire: a stale recurring task gets one final delivery (above) then drops.
    if (stale) {
      this.removeTasks([task.id]);
      return false;
    }
  }
}
