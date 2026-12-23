import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

interface Scope {
  /** Digest of everything that happened before this point, by the script's structure. */
  base: string;
  /** A call before this point ran live, so what follows may see different files or results. */
  diverged: boolean;
  /** Finished parallel()/pipeline() calls, by the order they were made in, not yet part of `base`. */
  readonly joined: Map<number, string>;
}

const digest = (...parts: readonly string[]): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/**
 * What a resumed run may take from its journal: a call whose own prompt and options are unchanged
 * and that comes after no call which ran live.
 *
 * "After" follows the script, never the clock. Every parallel() thunk and every pipeline() item is
 * a line of its own: it comes after what preceded the call that forked it, and after its own
 * earlier steps. What follows the parallel() or pipeline() comes after all of its lines. Which
 * agent happened to finish first therefore changes no key, and editing one item leaves the
 * others cached. Steps in one line stay ordered even when their prompts share nothing, because
 * "run the tests" depends on the edit before it through the files alone.
 *
 * Concurrency a script builds by hand, such as `Promise.all` over async functions, is one line.
 * It resumes safely, but an item that finishes earlier than last time can cost the rest its cache.
 */
export class ReplayScopes {
  private readonly current = new AsyncLocalStorage<Scope>();
  private readonly root: Scope = { base: "", diverged: false, joined: new Map() };
  private readonly seen = new Map<string, number>();
  private forks = 0;

  /** Place the next agent() call. Synchronous, so calls made together keep the order they were made in. */
  place(content: string): string {
    const scope = this.scope();
    const position = digest(scope.base, content);
    // The same call at the same place, e.g. three identical votes. Interchangeable, so counting will do.
    const nth = this.seen.get(position) ?? 0;
    this.seen.set(position, nth + 1);
    return scope.base = nth === 0 ? position : digest(position, String(nth));
  }

  get diverged(): boolean { return this.scope().diverged; }
  diverge(): void { this.scope().diverged = true; }

  /** Run each branch on a line of its own, then place what follows after all of them. */
  async fork<T>(branches: readonly (() => T | Promise<T>)[]): Promise<PromiseSettledResult<Awaited<T>>[]> {
    const parent = this.scope();
    const order = this.forks++;
    const scopes = branches.map((): Scope => ({ base: parent.base, diverged: parent.diverged, joined: new Map() }));
    const settled = await Promise.allSettled(branches.map((branch, i) => this.current.run(scopes[i]!, async () => branch())));
    parent.joined.set(order, digest(...scopes.map(scope => this.fold(scope).base)));
    parent.diverged ||= scopes.some(scope => scope.diverged);
    return settled;
  }

  private scope(): Scope { return this.fold(this.current.getStore() ?? this.root); }

  private fold(scope: Scope): Scope {
    if (scope.joined.size) {
      const joined = [...scope.joined].sort(([a], [b]) => a - b).map(([, value]) => value);
      scope.joined.clear();
      scope.base = digest(scope.base, ...joined);
    }
    return scope;
  }
}
