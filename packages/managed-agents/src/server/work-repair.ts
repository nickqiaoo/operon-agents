import { deliverReport } from "./reports.ts";
import { refreshId } from "./internal-events.ts";
import { dispatch } from "./tasks.ts";
import type { SessionWork } from "./work.ts";

const REPAIR_INTERVAL_MS = 1_000;
const REPAIR_BACKOFF_MS = 5_000;

export interface WorkRepairOptions {
  readonly work: SessionWork;
  readonly active: () => boolean;
  /** Something was delivered, so a session may now be claimable. */
  readonly onDelivered: () => void;
  readonly onError: (error: unknown, sessionId: string) => void;
}

/** Finishes what a holder that died left undone: undelivered task messages, expired children,
 *  and remote work that is due for another look. */
export class WorkRepair {
  private next = 0;
  /** One bounded page per operation, independent of claims and of the other two operations. */
  private readonly pages = new Map<string, Promise<void>>();
  private readonly options: WorkRepairOptions;

  constructor(options: WorkRepairOptions) { this.options = options; }

  /** Start whatever is due and return at once. */
  tick(now: number): void {
    if (now < this.next) return;
    this.next = now + REPAIR_INTERVAL_MS;
    const { work } = this.options;
    const { tasks, refreshes } = work;
    if (tasks) {
      this.page("(task delivery)", () => tasks.outbox(), task => task.result ? task.parentId : task.childId,
        task => dispatch(work, task), (task, until) => tasks.deferDelivery(task, until));
      this.page("(task expiry)", () => tasks.expired(now), child => child,
        child => work.wake(child), (child, until) => tasks.deferExpiry(child, now, until));
    }
    this.page("(session reports)", () => work.pendingReports(), state => state.to,
      state => deliverReport(work, state),
      (state, until) => work.finishReport(state.latest!.from, state.latest!.id, until));
    if (refreshes) {
      this.page("(remote refresh)", () => refreshes.due(), row => row.sessionId,
        ({ sessionId, at }) => work.append(sessionId, [{ acceptedAt: at, event: {
          type: "external.wake", source: "remote_tasks", event_id: String(at), id: refreshId(at), processed_at: null,
        } }], "existing"),
        ({ sessionId, at }, until) => refreshes.defer(sessionId, at, until));
    }
  }

  async settled(): Promise<void> { await Promise.allSettled(this.pages.values()); }

  private page<T>(
    name: string, read: () => Promise<readonly T[]>, id: (item: T) => string,
    deliver: (item: T) => Promise<void>, defer: (item: T, until: number) => Promise<void>,
  ): void {
    if (this.pages.has(name)) return;
    const { active, onDelivered, onError } = this.options;
    const run = async () => {
      for (const item of await read()) {
        if (!active()) break;
        try {
          await deliver(item);
          onDelivered();
        }
        catch (error) {
          onError(error, id(item));
          // A full page of bad destinations must also leave room for the next page.
          try { await defer(item, Date.now() + REPAIR_BACKOFF_MS); }
          catch (cause) { onError(cause, id(item)); }
        }
      }
    };
    this.pages.set(name, run().catch(error => onError(error, name)).finally(() => this.pages.delete(name)));
  }
}
