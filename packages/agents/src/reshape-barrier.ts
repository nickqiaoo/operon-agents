import { BarrierTimeout, HarnessBusyError } from "./errors.ts";

interface Hold {
  readonly quiescent: Promise<void>;
  release(): void;
}

interface HoldableSession {
  readonly id: string;
  attachedExtensionIds(): readonly string[];
  holdAtBoundary(): Hold;
}

/**
 * The barrier a coordinated extension change crosses (docs/architecture.md §5.5), shared by
 * by-value and file extensions. One at a time per harness.
 */
export class ReshapeBarrier<S extends HoldableSession> {
  private readonly sessions: () => ReadonlyMap<string, S>;
  private holds: Map<string, Hold> | undefined;

  constructor(sessions: () => ReadonlyMap<string, S>) {
    this.sessions = sessions;
  }

  /** A session appearing while the barrier holds is gated at birth: it must not start a run
   *  mid-swap. It has no run, so it never delays the rendezvous. */
  join(session: S): void {
    this.holds?.set(session.id, session.holdAtBoundary());
  }

  /**
   * Gate every session holding one of `extensionIds` (synchronously, FIRST — the set of running
   * sessions only shrinks from there), rendezvous bounded by `timeoutMs` (a straggler throws
   * {@link BarrierTimeout} and nothing ran), then run `fn` in the globally quiet moment. `held()`
   * reads live, so sessions born gated during the barrier are included. Every gate is released
   * whatever happens.
   */
  async run(extensionIds: readonly string[], timeoutMs: number, fn: (held: () => readonly S[]) => Promise<void>): Promise<void> {
    if (this.holds !== undefined) throw new HarnessBusyError("another barrier operation is already in progress");
    const holds = this.holds = new Map<string, Hold>();
    try {
      for (const session of this.sessions().values()) {
        const ids = session.attachedExtensionIds();
        if (extensionIds.some((id) => ids.includes(id))) this.join(session);
      }
      const stuck = await rendezvous(holds, timeoutMs);
      if (stuck.length > 0) throw new BarrierTimeout(stuck);
      await fn(() => [...holds.keys()].map((id) => this.sessions().get(id)).filter((session): session is S => session !== undefined));
    } finally {
      for (const hold of holds.values()) hold.release();
      this.holds = undefined;
    }
  }
}

/** Await every hold's quiescent within the budget; report who is still running on expiry. */
async function rendezvous(holds: ReadonlyMap<string, Hold>, timeoutMs: number): Promise<readonly string[]> {
  if (holds.size === 0) return [];
  const remaining = new Set(holds.keys());
  for (const [id, hold] of holds) void hold.quiescent.then(() => remaining.delete(id));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = await Promise.race([
    Promise.all([...holds.values()].map((hold) => hold.quiescent)).then(() => false),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), timeoutMs); }),
  ]);
  clearTimeout(timer);
  return timedOut ? [...remaining] : [];
}
