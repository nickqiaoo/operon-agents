/**
 * A latch that remembers. `raise` sets it; `take` reads and clears it; `wait` resolves at the
 * next raise, or at once if one is pending. Raises are never lost between a `take` and a `wait`.
 */
export class Wakeup {
  private pending = false;
  private waiters: Array<() => void> = [];

  raise(): void {
    this.pending = true;
    for (const waiter of this.waiters.splice(0)) waiter();
  }

  take(): boolean {
    const was = this.pending;
    this.pending = false;
    return was;
  }

  wait(): Promise<void> {
    if (this.pending) return Promise.resolve();
    return new Promise((resolve) => { this.waiters.push(resolve); });
  }
}
