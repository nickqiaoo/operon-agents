import { randomUUID } from "node:crypto";
import { CODE_OUTPUT_RECORD, renderCodeOutput, type CodeRunEvent } from "./code-output.ts";
import type { SessionStore } from "../../store/store.ts";
import type { ToolOutput, ToolProgress, ToolUpdate } from "../types.ts";

/** Only bytes awaiting storage count against this session-wide budget. */
export class OutputBudget {
  private used = 0;
  private readonly limit: number;

  constructor(limit = 8 * 1024 * 1024) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Invalid output buffer budget");
    this.limit = limit;
  }

  reserve(bytes: number): boolean {
    if (this.used + bytes > this.limit) return false;
    this.used += bytes;
    return true;
  }

  release(bytes: number): void { this.used -= bytes; }
}

const MEMORY_BYTES = 64 * 1024;
const PENDING_BYTES = 1024 * 1024;
const BATCH_BYTES = 64 * 1024;
const FLUSH_MS = 250;
const STORAGE_TIMEOUT_MS = 30_000;

/** A timed-out append may already have been committed. Stop this writer, never resend. */
async function append(store: SessionStore, address: string, event: CodeRunEvent, endBytes: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      store.appendRecord({ address, type: "custom", name: CODE_OUTPUT_RECORD, data: { ...event, endBytes } }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Task output storage timed out")), STORAGE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** One immutable shard per execution attempt. Keep small foreground work entirely transient.
 * A transfer and a spill use the same chain, so writes during admission cannot overtake the prefix. */
class RecordWriter {
  private readonly store: SessionStore;
  private readonly budget: OutputBudget;
  private readonly threshold: number;
  private readonly report: (reason: string) => void;
  private events: CodeRunEvent[] = [];
  private bytes = 0;
  private endBytes = 0;
  private buffered = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private tail: Promise<void> = Promise.resolve();
  private storageFailed = false;
  address?: string;
  failure?: string;

  constructor(store: SessionStore, budget: OutputBudget, threshold: number, report: (reason: string) => void) {
    if (!Number.isSafeInteger(threshold) || threshold < 0 || threshold > PENDING_BYTES) {
      throw new RangeError("Invalid output spill threshold");
    }
    this.store = store;
    this.budget = budget;
    this.threshold = threshold;
    this.report = report;
  }

  private fail(reason: string): void {
    if (this.failure) return;
    this.failure = reason;
    this.report(reason);
  }

  private release(bytes: number): void {
    this.buffered -= bytes;
    this.budget.release(bytes);
  }

  tryWrite(event: CodeRunEvent): boolean {
    if (this.failure) return false;
    const length = Buffer.byteLength(renderCodeOutput(event));
    if (this.buffered + length > PENDING_BYTES || !this.budget.reserve(length)) {
      this.fail("Output buffer full. The task log is incomplete.");
      return false;
    }
    this.buffered += length;
    this.bytes += length;
    const last = this.events.at(-1);
    if (last?.type === "console" && event.type === "console" && last.stream === event.stream) last.text += event.text;
    else this.events.push(event);
    if (!this.address && this.bytes <= this.threshold) return true;
    if (!this.address || this.bytes >= BATCH_BYTES) this.flush();
    else this.timer ??= setTimeout(() => this.flush(), FLUSH_MS);
    return true;
  }

  async write(text: string, stream: "stdout" | "stderr"): Promise<void> {
    // Large producers can yield between batches. Split on character boundaries only.
    for (let start = 0; start < text.length && !this.failure;) {
      let end = Math.min(text.length, start + BATCH_BYTES / 4);
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
      const part = text.slice(start, end);
      if (this.buffered + Buffer.byteLength(part) > PENDING_BYTES) {
        this.flush();
        await this.tail;
      }
      if (!this.tryWrite({ type: "console", stream, text: part })) break;
      if (this.address) await this.tail;
      start = end;
    }
  }

  private flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.events.length && this.address) return;
    const address = this.address ??= "code-run:" + randomUUID();
    const batch = this.events;
    if (!batch.length) batch.push({ type: "open" });
    const bytes = this.bytes;
    this.events = [];
    this.bytes = 0;
    this.tail = this.tail.then(async () => {
      try {
        if (this.storageFailed) return;
        for (const event of batch) {
          this.endBytes += Buffer.byteLength(renderCodeOutput(event));
          await append(this.store, address, event, this.endBytes);
        }
      } catch {
        this.storageFailed = true;
        this.fail("Unable to save task output. Output may be incomplete.");
      } finally {
        this.release(bytes);
      }
    });
  }

  async prepare(): Promise<string> {
    if (this.failure) throw new Error(this.failure);
    this.flush();
    // Capture this watermark. A producer can continue while the store acknowledges it.
    await this.tail;
    if (this.failure) throw new Error(this.failure);
    return this.address!;
  }

  async finish(event: Extract<CodeRunEvent, { type: "result" | "error" }>): Promise<void> {
    if (!this.address || this.failure) return;
    this.flush();
    await this.tail;
    this.tryWrite(event);
  }

  async close(): Promise<void> {
    if (this.address) this.flush();
    else {
      this.release(this.bytes);
      this.events = [];
      this.bytes = 0;
    }
    await this.tail;
  }
}

/** A transient progress channel, with optional ordered records for a detachable program. */
export class ExecutionOutput implements ToolOutput {
  readonly status = { incomplete: false };
  private emit?: (update: ToolUpdate) => void;
  private writer?: RecordWriter;
  private closing?: Promise<void>;

  constructor(emit: (update: ToolUpdate) => void) { this.emit = emit; }

  enableRecords(store: SessionStore, budget: OutputBudget, threshold = MEMORY_BYTES): void {
    this.writer = new RecordWriter(store, budget, threshold, text => {
      this.status.incomplete = true;
      this.progress({ kind: "status", text });
    });
  }

  get address(): string | undefined { return this.writer?.address; }
  prepare(): Promise<string> {
    if (!this.writer || this.closing) throw new Error("No active output writer");
    return this.writer.prepare();
  }

  async write(text: string, stream: "stdout" | "stderr" = "stdout"): Promise<void> {
    if (this.closing || !text) return;
    const pending = this.writer?.write(text, stream);
    this.emit?.({ kind: stream, text });
    await pending;
  }

  tryWrite(text: string, stream: "stdout" | "stderr" = "stdout"): boolean {
    if (this.closing || !text) return !this.closing;
    const accepted = this.writer?.tryWrite({ type: "console", stream, text }) ?? true;
    this.emit?.({ kind: stream, text });
    return accepted;
  }

  toolCompleted(event: { name: string; ok: boolean; ms: number }): void {
    if (this.closing) return;
    const record = { ...event, type: "tool.completed" } as const;
    this.writer?.tryWrite(record);
    this.emit?.({ kind: "stdout", text: renderCodeOutput(record) });
  }

  progress(event: ToolProgress): void {
    if (!this.closing) this.emit?.(event);
  }

  detach(): void { this.emit = undefined; }

  close(final?: { type: "result" | "error"; text: string }): Promise<void> {
    this.detach();
    const writer = this.writer;
    return this.closing ??= (async () => {
      if (final) await writer?.finish(final);
      await writer?.close();
    })();
  }
}
