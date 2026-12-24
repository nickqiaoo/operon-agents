import type { ChatModel } from "../llm/define-model.ts";
import type { LlmRequest } from "../llm/model.ts";
import { estimateTokensForMessages } from "../llm/tokens.ts";
import type { Usage } from "../protocol/index.ts";
import type { Message } from "../protocol/index.ts";
import type { PromptOrigin } from "../store/origin.ts";
import {
  type AgentRecord,
  type AgentRecordBody,
  appendAudit,
  compactionSummaryOrigin,
  DEFAULT_ADDRESS,
  reduceHistory,
  type SessionStore,
  summaryMessage,
} from "../store/store.ts";
import { loadedToolsForCompaction } from "../tool/search/loaded.ts";

export { summaryMessage } from "../store/store.ts";

export interface CompactionApply {
  readonly summary: string;
  readonly compactedCount: number;
  /** Indices into the old prefix, in chronological order. */
  readonly retained?: readonly number[];
  readonly tokensBefore: number;
  readonly tokensAfter: number;
}

/**
 * Called for EVERY journaled history mutation, in the same synchronous block as the mutation.
 *
 * This exists so journaling and broadcasting are one act instead of two. Before it, each call
 * site had to remember to emit an event next to its mutation — and three times it didn't:
 * `injectAtTurnBoundary` skipped `message.appended`, `replaceHistory` emitted nothing at all,
 * and `applyCompaction`'s event carried counts but not enough to reproduce the splice. The
 * shape of that bug is always the same: the hand that writes the log and the hand that
 * broadcasts are two hands.
 *
 * MUST be synchronous. A consumer folding these into state (see `SessionProjection`) relies on
 * mutation-and-notify being one uninterrupted block; an `await` in here reopens exactly the
 * race the projection exists to remove.
 */
export type HistoryChangeListener = (record: AgentRecord) => void;

export interface ConversationContextOptions {
  readonly store?: SessionStore;
  readonly address?: string;
  readonly history?: readonly Message[];
  /** See {@link HistoryChangeListener}. Independent of `store`: a storeless context still
   *  broadcasts, because observability must not depend on persistence being configured. */
  readonly onHistoryChange?: HistoryChangeListener;
}

/** What a request sends ahead of its messages: the part a provider caches first. */
export interface RequestPrefix {
  readonly systemPrompt?: string;
  readonly tools?: LlmRequest["tools"];
  readonly params?: LlmRequest["params"];
  readonly sessionId?: string;
  /** The history was sent through `withToolLoads`. */
  readonly deferEnabled: boolean;
}

function modelKeyOf(model: ChatModel): string {
  return JSON.stringify([model.provider, model.api, model.id]);
}

export class ConversationContext {
  private readonly _history: Message[];
  private contextUsage?: {
    readonly model: string;
    readonly input: number;
    readonly output: number;
    readonly historyEstimate: number;
  };

  private lastRequest?: { readonly model: string; readonly prefix: RequestPrefix };

  /** Remember how this conversation was last sent, so compaction can send it the same way and
   * have the provider read the history from its cache instead of billing all of it again. */
  recordRequest(model: ChatModel, request: LlmRequest, deferEnabled: boolean): void {
    const sessionId = request.providerOptions?.["sessionId"];
    this.lastRequest = {
      model: modelKeyOf(model),
      prefix: {
        systemPrompt: request.systemPrompt,
        tools: request.tools,
        params: request.params,
        ...(typeof sessionId === "string" ? { sessionId } : {}),
        deferEnabled,
      },
    };
  }

  /** Undefined until this context has sent `model` a request. */
  requestPrefix(model: ChatModel): RequestPrefix | undefined {
    return this.lastRequest?.model === modelKeyOf(model) ? this.lastRequest.prefix : undefined;
  }

  /** Capture the provider's per-request usage, never the session's cumulative billing total.
   * Called after appending the response, before appending tool results. */
  recordContextUsage(model: ChatModel, usage: Usage): void {
    const counts = [usage.input, usage.cacheRead, usage.cacheWrite, usage.output];
    const input = usage.input + usage.cacheRead + usage.cacheWrite;
    if (!counts.every((value) => Number.isFinite(value) && value >= 0) || input <= 0) {
      this.contextUsage = undefined;
      return;
    }
    this.contextUsage = {
      model: modelKeyOf(model),
      input,
      output: usage.output,
      historyEstimate: estimateTokensForMessages(this.messages),
    };
  }

  /** Exact input occupancy of the last measured request. Categories are estimated separately. */
  observedInputTokens(model: ChatModel): number | undefined {
    return this.getModelUsage(model)?.input;
  }

  /** For the next compaction decision only: measured input + output, then newly added history.
   * History replacement/compaction invalidates this baseline instead of carrying old usage over. */
  projectedContextTokens(model: ChatModel): number | undefined {
    const usage = this.getModelUsage(model);
    if (usage === undefined) return undefined;
    return usage.input + usage.output + Math.max(0, estimateTokensForMessages(this.messages) - usage.historyEstimate);
  }

  private getModelUsage(model: ChatModel): typeof this.contextUsage {
    return this.contextUsage?.model === modelKeyOf(model)
      ? this.contextUsage
      : undefined;
  }
  private readonly store?: SessionStore;
  private readonly onHistoryChange?: HistoryChangeListener;
  readonly address: string;
  /** Runtime provenance for live messages; replay rebuilds it from record origins. */
  private readonly origins = new WeakMap<Message, PromptOrigin>();
  private writeChain: Promise<void> = Promise.resolve();
  /** Audit writes in flight (never rejects — see `audit`). */
  private auditWrites: Promise<void> = Promise.resolve();
  /** Errors from failed appendRecord calls, surfaced (and cleared) on the next flush(). */
  private writeErrors: unknown[] = [];

  constructor(options: ConversationContextOptions = {}) {
    this.store = options.store;
    this.onHistoryChange = options.onHistoryChange;
    this.address = options.address ?? DEFAULT_ADDRESS;
    this._history = [];
    if (options.history) this.seed(options.history);
  }

  get history(): readonly Message[] {
    return this._history;
  }

  /** Live model-visible history. READONLY on purpose: every mutation must go through
   *  `appendMessage`/`replaceHistory`/`applyCompaction` so it is journaled — pushing into
   *  this array directly would silently diverge the live context from what replay
   *  reconstructs (the same live-vs-durable split the shard log exists to prevent). */
  get messages(): readonly Message[] {
    return this._history;
  }

  seed(messages: readonly Message[]): void {
    for (const message of messages) this.appendMessage(message);
  }

  // The three history mutators. Each applies the change to live state FIRST and journals
  // second, so that by the time `onHistoryChange` fires (inside `journal`) this context
  // already reads as the new state — matching the order call sites used to emit in by hand.

  appendMessage(message: Message, origin?: PromptOrigin): void {
    this._history.push(message);
    if (origin !== undefined) this.origins.set(message, origin);
    this.journal({ type: "context.append_message", message, origin });
  }

  applyCompaction(c: CompactionApply): void {
    // Deferred-tool definitions the removed prefix loaded for calls the tail keeps ride on the
    // summary's origin (see `CompactionSummaryOrigin.loadedTools`), computed before the splice.
    this.contextUsage = undefined;
    const loadedTools = loadedToolsForCompaction(this, c.compactedCount);
    const summary = summaryMessage(c.summary);
    const retained = c.retained ?? [];
    this._history.splice(0, c.compactedCount, summary, ...retained.map((i) => this._history[i]!));
    this.origins.set(summary, compactionSummaryOrigin(loadedTools));
    // The record carries the kept tail itself, so it is a checkpoint: replay can start here
    // without the messages before it (see `isCheckpointRecord`).
    const kept = this._history.slice(1);
    const keptOrigins = kept.map((message) => this.origins.get(message) ?? null);
    this.journal({
      type: "context.apply_compaction",
      summary: c.summary,
      // Pinned so the summary message replay builds is identical to this one.
      summaryTimestamp: summary.timestamp,
      kept,
      ...(keptOrigins.some((origin) => origin !== null) ? { keptOrigins } : {}),
      compactedCount: c.compactedCount,
      ...(retained.length ? { retained } : {}),
      tokensBefore: c.tokensBefore,
      tokensAfter: c.tokensAfter,
      ...(loadedTools.length > 0 ? { loadedTools } : {}),
    });
  }

  replaceHistory(messages: readonly Message[]): void {
    this.contextUsage = undefined;
    const origins = messages.map((message) => this.origins.get(message) ?? null);
    this._history.splice(0, this._history.length, ...messages);
    this.journal({
      type: "context.replace",
      messages: [...messages],
      ...(origins.some((origin) => origin !== null) ? { origins } : {}),
    });
  }

  originOf(message: Message): PromptOrigin | undefined {
    return this.origins.get(message);
  }

  record(body: AgentRecordBody): void {
    this.journal(body);
  }

  /**
   * Write `body` to the session's audit shard, about this context's shard — for what nothing
   * restores or replays from (an approval, a dropped partial). Best effort and unordered against
   * this context's own records: a failed audit write is swallowed, never a turn's failure.
   * `flush` waits for it to land.
   */
  audit(body: AgentRecordBody): void {
    if (this.store === undefined) return;
    const write = appendAudit(this.store, body, this.address).then(() => undefined, () => undefined);
    this.auditWrites = Promise.all([this.auditWrites, write]).then(() => undefined);
  }

  /**
   * Wait for all journaled records to finish writing. Throws (once) if any write in the
   * batch since the last flush failed — a failed record is never silently dropped from
   * this check, even though the chain itself keeps moving so later records still get their
   * own write attempt (see `journal`).
   */
  async flush(): Promise<void> {
    await this.writeChain;
    await this.auditWrites;
    if (this.writeErrors.length > 0) {
      const errors = this.writeErrors.splice(0, this.writeErrors.length);
      throw new AggregateError(errors, `${String(errors.length)} record(s) failed to persist to the session store`);
    }
  }

  /**
   * Replace live state from this context's shard, WITHOUT re-journaling (resume). Records of
   * other addresses are skipped, so a caller may hand in the whole session log: the open-time
   * pre-build does exactly that, and folding a subagent's shard into `main` would splice its
   * turns between main's tool calls and results.
   */
  loadFromRecords(records: readonly AgentRecord[]): void {
    this.contextUsage = undefined;
    const own = records.filter((record) => (record.address ?? DEFAULT_ADDRESS) === this.address);
    const { messages, origins } = reduceHistory(own);
    this._history.splice(0, this._history.length, ...messages);
    for (let i = 0; i < messages.length; i++) {
      const origin = origins[i];
      if (origin !== undefined) this.origins.set(messages[i]!, origin);
    }
  }

  private journal(body: AgentRecordBody): void {
    const record: AgentRecord = { time: Date.now(), address: this.address, ...body };
    // Storeless contexts broadcast here. Stored contexts normally omit this listener: their
    // publication-aware SessionStore turns this same record into the event, immediately or
    // after commit according to the session policy.
    this.onHistoryChange?.(record);
    if (this.store === undefined) return;
    const store = this.store;
    // Start the append synchronously. A publication-aware store uses this exact call boundary
    // to emit immediately (local mode) or enqueue append→emit atomically (managed mode). The
    // chain below remains the flush/error ledger; store implementations own append ordering.
    const write = store.appendRecord(record);
    this.writeChain = this.writeChain.then(async () => {
      await write.catch((error: unknown) => {
        this.writeErrors.push(error);
      });
    });
  }
}

export async function replayContext(
  store: SessionStore,
  address?: string,
  onHistoryChange?: HistoryChangeListener,
): Promise<ConversationContext> {
  // The listener is wired but deliberately not fired for the replayed records: `loadFromRecords`
  // bypasses `journal`, because replaying is not a new history change — a consumer that seeded
  // itself from the same log would otherwise see every message twice.
  const ctx = new ConversationContext({ store, address, ...(onHistoryChange !== undefined ? { onHistoryChange } : {}) });
  ctx.loadFromRecords(await readShardTail(store, ctx.address));
  return ctx;
}

/**
 * A shard's records from its newest checkpoint on — all a replay needs, since a checkpoint does
 * not depend on what precedes it. A store that cannot locate the checkpoint returns the whole
 * shard, which folds to the same result.
 */
export async function readShardTail(store: SessionStore, address: string = DEFAULT_ADDRESS): Promise<AgentRecord[]> {
  const records: AgentRecord[] = [];
  for await (const record of store.readRecords({ address, fromCheckpoint: true })) records.push(record);
  return records;
}
