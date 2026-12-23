import { createHash } from "node:crypto";
import type { ToolSchema } from "../protocol/index.ts";
import { promptContentKey, promptSnapshotKey, type SessionStore } from "../store/index.ts";

/** The parts of a system prompt that can differ between two opens of one session. */
export interface PromptInputs {
  readonly date?: string;
  /** Absent when the agent does not render them. */
  readonly files?: readonly { readonly path: string; readonly text: string }[];
  readonly additional?: string;
}

export interface SystemPromptState {
  readonly inputs: PromptInputs;
  readonly digest: string;
  /** For a prompt from the framework's own template: its text, and what else it was rendered from. */
  readonly builtin?: { readonly text: string; readonly frame: string };
}

/**
 * What a conversation's requests start with, as last sent. A provider only reads the conversation
 * from its cache while these bytes stay the same, so later requests repeat them.
 */
export interface PromptSnapshot {
  readonly system: SystemPromptState;
  /** Absent until a request went out. */
  readonly tools?: readonly ToolSchema[];
  /** The compaction it was made after. */
  readonly compactedAt?: number;
}

/** The stored form. Subagents of one type start alike, so the contents are kept once per digest. */
interface StoredSnapshot {
  readonly system: string;
  readonly tools?: string;
  readonly compactedAt?: number;
}

/** The prompt snapshots of one session, by the address of the conversation. */
export class PromptSnapshots {
  private readonly store: SessionStore | undefined;
  private readonly live = new Map<string, PromptSnapshot>();
  private readonly digests = new WeakMap<object, string>();
  private readonly written = new Set<string>();

  constructor(store: SessionStore | undefined) {
    this.store = store;
  }

  async load(address: string): Promise<PromptSnapshot | undefined> {
    const known = this.live.get(address);
    if (known !== undefined || this.store === undefined) return known;
    const stored = await this.store.getState(promptSnapshotKey(address)) as StoredSnapshot | null;
    if (typeof stored?.system !== "string") return undefined;
    const [system, tools] = await Promise.all([
      this.read<SystemPromptState>(stored.system),
      stored.tools === undefined ? undefined : this.read<readonly ToolSchema[]>(stored.tools),
    ]);
    if (system === undefined) return undefined;
    const snapshot = {
      system,
      ...(tools !== undefined ? { tools } : {}),
      ...(stored.compactedAt !== undefined ? { compactedAt: stored.compactedAt } : {}),
    };
    this.live.set(address, snapshot);
    return snapshot;
  }

  async save(address: string, snapshot: PromptSnapshot): Promise<void> {
    this.live.set(address, snapshot);
    if (this.store === undefined) return;
    const stored: StoredSnapshot = {
      system: await this.write(snapshot.system),
      ...(snapshot.tools !== undefined ? { tools: await this.write(snapshot.tools) } : {}),
      ...(snapshot.compactedAt !== undefined ? { compactedAt: snapshot.compactedAt } : {}),
    };
    await this.store.putState(promptSnapshotKey(address), stored);
  }

  /** Kept as a string: a store may reorder the keys of an object, and the bytes have to match. */
  private async write(content: object): Promise<string> {
    const known = this.digests.get(content);
    if (known !== undefined) return known;
    const text = JSON.stringify(content);
    const digest = digestOf(text);
    if (!this.written.has(digest)) {
      await this.store!.putState(promptContentKey(digest), text);
      this.written.add(digest);
    }
    this.digests.set(content, digest);
    return digest;
  }

  private async read<T extends object>(digest: string): Promise<T | undefined> {
    const text = await this.store!.getState(promptContentKey(digest));
    if (typeof text !== "string") return undefined;
    const content = JSON.parse(text) as T;
    this.written.add(digest);
    this.digests.set(content, digest);
    return content;
  }
}

export function digestOf(text: string | undefined): string {
  return createHash("sha256").update(text ?? "").digest("hex").slice(0, 32);
}
