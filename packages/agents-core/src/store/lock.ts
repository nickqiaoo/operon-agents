import type { SessionStore } from "./store.ts";

/**
 * Exclusive right to run a session, as the store and the harness see it.
 *
 * `Session.withRunLock` serializes runs sharing one `Session` OBJECT and nothing more. Across
 * processes, whoever hands out the work decides who runs a session, and passes the lease it was
 * granted along; this module takes none itself. Managed workers claim theirs from the work table
 * and renew it there.
 *
 * A holder can lose its lease without knowing: a long GC pause is enough for it to expire while
 * the process is frozen, after which another node legitimately takes over. Two defenses, and only
 * the second is a mechanism:
 *
 *  - `signal` aborts when the lease is lost, so a well-behaved holder stops on its own.
 *    Best-effort: a process that is frozen or wedged never observes it.
 *  - `fence` is a monotonically increasing token, bumped on every acquire. A backend that can
 *    compare-and-set on write rejects anything carrying a fence lower than the current one — the
 *    stale holder is stopped whether or not it cooperates. Enforcement is a property of the store.
 */

/** Raised when the session is being run elsewhere. Retry after the holder finishes. */
export class SessionBusyError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string, message = `session "${sessionId}" is currently held by another runner`) {
    super(message);
    this.name = "SessionBusyError";
    this.sessionId = sessionId;
  }
}

export interface SessionLease {
  readonly sessionId: string;
  /**
   * Monotonic fencing token for this holder, bumped on every successful acquire. Carry it on
   * writes so a backend that can enforce it rejects a stale holder's writes.
   */
  readonly fence: number;
  /** Aborts when the lease is lost or released — runs should treat it as a cancel. */
  readonly signal: AbortSignal;
  /** A local deadline check for writes. Distributed stores must also compare the fence atomically. */
  assertCurrent?(): void;
  /** Extend the lease. `false` means it is gone (taken over, or expired) — stop working. */
  renew(): Promise<boolean>;
  /** Give it up. Idempotent. */
  release(): Promise<void>;
}

export function assertSessionLease(lease: SessionLease, id: string): void {
  if (lease.sessionId !== id || !Number.isSafeInteger(lease.fence) || lease.fence < 1) {
    throw new SessionBusyError(id, "Invalid session lease");
  }
  lease.assertCurrent?.();
  if (lease.signal.aborted) throw new SessionBusyError(id, "Session lease lost");
}

/** Check immediately before issuing a write, including writes by extensions during close.
 * The underlying repository is still responsible for fencing in-flight operations. */
export function leasedStore(store: SessionStore, lease: SessionLease): SessionStore {
  const check = () => assertSessionLease(lease, lease.sessionId);
  return {
    async appendRecord(record) { check(); return store.appendRecord(record); },
    async putState(key, value) { check(); await store.putState(key, value); },
    async deleteState(key) { check(); await store.deleteState(key); },
    putSessionSettings: store.putSessionSettings && (async values => { check(); await store.putSessionSettings!(values); }),
    rewrite: store.rewrite && (async address => { check(); await store.rewrite!(address); }),
    getState: store.getState.bind(store),
    readRecords: store.readRecords.bind(store),
    readRecordPage: store.readRecordPage.bind(store),
    beginStateSnapshot: store.beginStateSnapshot?.bind(store),
    listStateKeys: store.listStateKeys?.bind(store),
    watch: store.watch?.bind(store),
    storageDir: store.storageDir?.bind(store),
    flush: store.flush?.bind(store),
    close: store.close?.bind(store),
  };
}
