import type { Usage } from "../protocol/index.ts";
import {
  type AgentRecord,
  type ReadRecordPageOptions,
  type ReadRecordsFilter,
  type RecordPage,
  SESSION_USAGE_KEY,
  type SessionStore,
  type StateKey,
} from "./store.ts";

export type DurableSessionState = "idle" | "interrupted";

/** The title a `meta` state write carries: `undefined` when it says nothing about it, `null` when
 *  it clears it. */
export function sessionMetaTitle(value: unknown): string | null | undefined {
  if (typeof value !== "object" || value === null || !("title" in value)) return undefined;
  const title = (value as { readonly title?: unknown }).title;
  return typeof title === "string" ? title : title === undefined ? null : undefined;
}

/** A summary's `usage`, from the JSON a catalog keeps; nothing when absent or unreadable. */
export function usageField(json: unknown): { readonly usage?: Usage } {
  if (typeof json !== "string" || json === "") return {};
  try {
    const parsed = JSON.parse(json) as Partial<Usage> | null;
    return typeof parsed?.totalTokens === "number" ? { usage: parsed as Usage } : {};
  } catch {
    return {};
  }
}

export function parseDurableState(value: unknown): DurableSessionState {
  return value === "interrupted" ? "interrupted" : "idle";
}

export interface SessionCatalogObserver {
  activity(at: number, source: "log" | "state"): void | Promise<void>;
  durableState(state: DurableSessionState, at: number): void | Promise<void>;
  metadata?(value: unknown, at: number): void | Promise<void>;
  /** The session's running usage moved (a root-agent turn ended; see `SessionSummary.usage`). */
  usage?(usage: Usage, at: number): void | Promise<void>;
  flush?(): Promise<void>;
}

/**
 * Decorates a repository-owned store with catalog maintenance. The session KV/log remains
 * authoritative: callbacks run only after the corresponding write succeeds, and a broken
 * derived catalog never turns that durable write into a reported failure. Repository startup
 * reconciliation repairs the resulting stale summary.
 */
export class CatalogSessionStore implements SessionStore {
  private readonly inner: SessionStore;
  private readonly observer: SessionCatalogObserver;
  readonly listStateKeys?: () => Promise<readonly StateKey[]>;
  readonly storageDir?: () => string | undefined;

  readonly putSessionSettings?: SessionStore["putSessionSettings"];

  constructor(inner: SessionStore, observer: SessionCatalogObserver) {
    this.inner = inner;
    if (inner.putSessionSettings) this.putSessionSettings = async values => {
      await inner.putSessionSettings!(values);
      await this.notify(() => this.observer.activity(Date.now(), "state"));
    };
    this.observer = observer;
    if (inner.listStateKeys !== undefined) this.listStateKeys = () => inner.listStateKeys!();
    if (inner.storageDir !== undefined) this.storageDir = () => inner.storageDir!();
  }

  async appendRecord(record: AgentRecord): Promise<string> {
    const sequence = await this.inner.appendRecord(record);
    const at = Date.now();
    await this.notify(() => this.observer.activity(at, "log"));
    return sequence;
  }

  readRecords(filter?: ReadRecordsFilter): AsyncIterable<AgentRecord> {
    return this.inner.readRecords(filter);
  }

  readRecordPage(options: ReadRecordPageOptions): Promise<RecordPage> {
    return this.inner.readRecordPage(options);
  }

  async putState(key: StateKey, value: unknown): Promise<void> {
    await this.inner.putState(key, value);
    const at = Date.now();
    await this.notify(() => {
      if (key === "interrupt") return this.observer.durableState("interrupted", at);
      if (key === "meta" && this.observer.metadata !== undefined) return this.observer.metadata(value, at);
      if (key === SESSION_USAGE_KEY && this.observer.usage !== undefined) return this.observer.usage(value as Usage, at);
      return this.observer.activity(at, "state");
    });
  }

  beginStateSnapshot(): () => void {
    return this.inner.beginStateSnapshot?.() ?? (() => {});
  }

  getState(key: StateKey): Promise<unknown | null> {
    return this.inner.getState(key);
  }

  async deleteState(key: StateKey): Promise<void> {
    await this.inner.deleteState(key);
    const at = Date.now();
    await this.notify(() => key === "interrupt"
      ? this.observer.durableState("idle", at)
      : this.observer.activity(at, "state"));
  }

  async flush(): Promise<void> {
    await this.inner.flush?.();
    await this.observer.flush?.();
  }

  async close(): Promise<void> {
    await this.inner.close?.();
    await this.observer.flush?.();
  }

  async rewrite(address?: string): Promise<void> {
    await this.inner.rewrite?.(address);
    await this.notify(() => this.observer.activity(Date.now(), "log"));
  }

  private async notify(callback: () => void | Promise<void>): Promise<void> {
    try {
      await callback();
    } catch {
      // Catalog is a rebuildable read model. The authoritative write above already committed.
    }
  }
}
