import { isCheckpointRecord, reduceHistory, type AgentRecord, type SessionStore } from "../../store/index.ts";
import type { Message, TextContent } from "../../protocol/index.ts";
import { codeOutputRecord } from "../../tool/execution/code-output.ts";
import type { TaskOutputLocation, BackgroundTaskOutputSnapshot, TaskOutputSource } from "../../tool/background-task.ts";

const MAX_BYTES = 1024 * 1024;

function deltaLimit(maxBytes?: number): number {
  const length = limit(maxBytes);
  if (length < 4) throw new Error("A delta window must fit one UTF-8 character (4 bytes)");
  return length;
}

function limit(maxBytes = MAX_BYTES): number {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error("Invalid output window");
  return Math.min(maxBytes, MAX_BYTES);
}

/**
 * UTF-8 window alignment. Every read in this file is a BYTE window over text — the tail of a
 * log, a delta from an offset — and a byte offset lands mid-character often enough to matter:
 * any CJK log produces a replacement character at the seam on essentially every read.
 *
 * Two directions, because the two window kinds are cut differently. A tail is cut at the
 * FRONT (start at `size - n`), so the fix is to skip a leading run of continuation bytes. A
 * delta is cut at the BACK (read `n` bytes from a cursor), so the fix is to drop a trailing
 * partial sequence and leave those bytes for the next read — which is why `nextCursor` must be
 * derived from the trimmed length, never from what was read.
 *
 * Deliberately not a StringDecoder: that carries state across calls, which is right for a
 * follower with one reader and wrong here, where reads are independent, repeatable, and may
 * come from several consumers at different offsets.
 */
function utf8ContinuationByte(byte: number): boolean {
  return (byte & 0b1100_0000) === 0b1000_0000;
}

/** Bytes a leading sequence needs, from its first byte. 1 when it is not a lead byte. */
function utf8SequenceLength(byte: number): number {
  if ((byte & 0b1000_0000) === 0) return 1;
  if ((byte & 0b1110_0000) === 0b1100_0000) return 2;
  if ((byte & 0b1111_0000) === 0b1110_0000) return 3;
  if ((byte & 0b1111_1000) === 0b1111_0000) return 4;
  return 1;
}

/** Offset of the first whole character, skipping a partial one the window opened inside of. */
function utf8AlignStart(buf: Buffer): number {
  const max = Math.min(buf.byteLength, 3);
  let i = 0;
  while (i < max && utf8ContinuationByte(buf[i]!)) i += 1;
  return i;
}

/** Length of the longest prefix that ends on a character boundary. */
function utf8AlignEnd(buf: Buffer): number {
  const len = buf.byteLength;
  // A sequence spans at most 4 bytes, so only the last 3 can be an unfinished one.
  for (let back = 1; back <= Math.min(3, len); back += 1) {
    const start = len - back;
    const byte = buf[start]!;
    if (utf8ContinuationByte(byte)) continue;
    const needed = utf8SequenceLength(byte);
    return needed > back ? start : len;
  }
  return len;
}

/** The journal record name workflow runs append under (see agent/workflow/journal.ts). */
const WORKFLOW_JOURNAL_ENTRY = "wf_journal";

/**
 * One journal entry as a line of a run's story.
 *
 * Deliberately a separate renderer from `renderWorkflowProgress`: that one formats LIVE events
 * for a terminal, this one formats RECORDS for a model reading back. The entries carry more
 * than the events did (a full result rather than a preview), and unknown types are skipped so
 * a record written by a newer version never breaks an older reader.
 */
function renderWorkflowJournalEntry(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const e = data as Record<string, unknown>;
  const where = [e["phase"], e["label"]].filter((v) => typeof v === "string" && v.length > 0).join(" / ");
  switch (e["type"]) {
    case "run":
      return `workflow: ${String(e["name"])}${e["args"] === undefined ? "" : `\nargs: ${safeJson(e["args"])}`}`;
    case "phase":
      return `── phase ${String(e["index"])}: ${String(e["title"])}`;
    case "started":
      return `▶ ${where || String(e["agentId"] ?? "agent")}`;
    case "result":
      return `✔ ${where || String(e["agentId"] ?? "agent")} → ${safeJson(e["result"])}`;
    case "error":
      return `✘ ${where || String(e["agentId"] ?? "agent")}: ${String(e["error"])}`;
    case "log":
      return String(e["message"]);
    case "outcome": {
      const outcome = e["ok"] === true
        ? `outcome: ${String(e["status"] ?? "completed")} (${String(e["agentCount"] ?? 0)} agents)\nresult: ${safeJson(e["result"])}`
        : `outcome: ${String(e["status"] ?? "failed")} (${String(e["agentCount"] ?? 0)} agents)\nerror: ${String(e["error"] ?? "")}`;
      return Array.isArray(e["failures"]) && e["failures"].length ? `${outcome}\nfailures: ${safeJson(e["failures"])}` : outcome;
    }
    default:
      return undefined;
  }
}

function safeJson(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** A snapshot-only value, such as a question response, starts at the beginning. */
function textSnapshot(text: string, maxBytes: number): BackgroundTaskOutputSnapshot {
  const full = Buffer.from(text, "utf-8");
  const window = full.subarray(0, Math.min(Math.max(0, Math.trunc(maxBytes)), full.byteLength));
  const aligned = window.subarray(0, utf8AlignEnd(window));
  return {
    content: aligned.toString("utf-8"),
    sizeBytes: full.byteLength,
    contentBytes: aligned.byteLength,
    truncated: full.byteLength > aligned.byteLength,
  };
}

function lastAssistantText(messages: readonly Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "assistant") continue;
    return message.content
      .filter((part): part is TextContent => part.type === "text")
      .map((part) => part.text)
      .join("");
  }
  return "";
}


/** A file cursor counts confirmed UTF-8 bytes. A snapshot ends at the same
 * boundary as a delta, even if it races a multi-byte write. */
export function fileOutput(file: Extract<TaskOutputLocation, { kind: "file" }>, validate: () => void): TaskOutputSource {
  const { files } = file.environment;
  const read = async (offset: number, length: number) => {
    validate();
    const bytes = length ? await files.read(file.path, { range: { offset, length, bounded: true } }) : Buffer.alloc(0);
    validate();
    return bytes;
  };
  return {
    async snapshot(maxBytes) {
      validate();
      const size = (await files.getInfo(file.path)).size;
      const length = Math.min(size, limit(maxBytes));
      const bytes = await read(size - length, length);
      const end = utf8AlignEnd(bytes);
      const text = bytes.subarray(utf8AlignStart(bytes), end);
      return {
        content: text.toString("utf8"), sizeBytes: size, contentBytes: text.length,
        truncated: text.length < size, nextCursor: "f:" + (size - length + end),
      };
    },
    async read(cursor = "f:0", maxBytes) {
      const index = /^f:(\d{1,16})$/.exec(cursor);
      const start = Number(index?.[1]);
      if (!Number.isSafeInteger(start)) throw new Error("Invalid file output cursor");
      const length = deltaLimit(maxBytes);
      const bytes = await read(start, length);
      const text = bytes.subarray(0, utf8AlignEnd(bytes));
      return {
        content: text.toString("utf8"), nextCursor: "f:" + (start + text.length),
        followable: true, hasMore: text.length > 0 && bytes.length === length,
      };
    },
  };
}

type Rendered = { text: string; endBytes?: number };

function renderRecord(record: AgentRecord, code: boolean): Rendered | undefined {
  if (code) return codeOutputRecord(record);
  if (record.type !== "custom" || record.name !== WORKFLOW_JOURNAL_ENTRY) return;
  const line = renderWorkflowJournalEntry(record.data);
  return line === undefined ? undefined : { text: line + "\n" };
}

/** The sequence is the last fully consumed record. Offset is inside the NEXT
 * record, so a page can split even a single very large event without losing bytes.
 * Sequence numbers are strings and may have gaps or exceed Number.MAX_SAFE_INTEGER. */
function recordPosition(cursor: string): { after?: string; skip: number } {
  const match = /^r:(0|[1-9]\d{0,18}):(\d{1,16})$/.exec(cursor);
  if (!match || !Number.isSafeInteger(Number(match[2]))) throw new Error("Invalid record output cursor");
  return { after: match[1] === "0" ? undefined : match[1], skip: Number(match[2]) };
}

export function recordOutput(store: SessionStore, address: string, code: boolean): TaskOutputSource {
  return {
    async read(cursor = "r:0:0", maxBytes) {
      let { after, skip } = recordPosition(cursor);
      const chunks: Buffer[] = [];
      let room = deltaLimit(maxBytes);
      for (;;) {
        const page = await store.readRecordPage({ address, after, order: "asc", limit: 8 });
        for (const { sequence, record } of page.data) {
          const bytes = Buffer.from(renderRecord(record, code)?.text ?? "");
          if (skip > bytes.length || (skip && utf8ContinuationByte(bytes[skip] ?? 0))) throw new Error("Invalid record output offset");
          const window = bytes.subarray(skip, skip + room);
          const n = utf8AlignEnd(window);
          if (n) chunks.push(window.subarray(0, n));
          if (skip + n < bytes.length) {
            return { content: Buffer.concat(chunks).toString("utf8"), followable: true, hasMore: true,
              nextCursor: `r:${after ?? "0"}:${skip + n}` };
          }
          after = sequence;
          room -= n;
          skip = 0;
        }
        if (!page.next || room === 0) {
          if (skip) throw new Error("Record output cursor points past the end");
          return { content: Buffer.concat(chunks).toString("utf8"), followable: true,
            hasMore: !!page.next, nextCursor: `r:${after ?? "0"}:0` };
        }
        after = page.next;
      }
    },
    async snapshot(maxBytes) {
      // Walk backwards from a single watermark. Code batches carry cumulative
      // byte counts, so a large program only needs the pages covering the tail.
      const chunks: Buffer[] = [];
      let after: string | undefined;
      let latest: string | undefined;
      let total = 0;
      let size: number | undefined;
      let room = limit(maxBytes);
      do {
        const page = await store.readRecordPage({ address, after, order: "desc", limit: 8 });
        latest ??= page.data[0]?.sequence;
        for (const { record } of page.data) {
          const entry = renderRecord(record, code);
          if (!entry) continue;
          size ??= entry.endBytes;
          const bytes = Buffer.from(entry.text);
          total += bytes.length;
          if (room > 0) {
            const tail = bytes.subarray(Math.max(0, bytes.length - room));
            chunks.push(tail.subarray(utf8AlignStart(tail)));
            room -= tail.length;
          }
          if (!room && size !== undefined) break;
        }
        after = page.next;
      } while (after && (room > 0 || size === undefined));
      const tail = Buffer.concat(chunks.reverse());
      const sizeBytes = size ?? total;
      return { content: tail.toString("utf8"), sizeBytes, contentBytes: tail.length,
        truncated: sizeBytes > tail.length, nextCursor: `r:${latest ?? "0"}:0` };
    },
  };
}

/** The answer's own sequence identifies a revision. Bookkeeping at the tip of
 * the shard must not restart a partially read answer. A checkpoint bounds
 * the backwards search. Never echo tool results or the user's text. */
export function conversationOutput(store: SessionStore, address: string): TaskOutputSource {
  // Once an answer is complete, the cursor advances to the shard tip so
  // idle followers never need to walk backwards through old progress events.
  const latest = async (seenThrough?: string) => {
    let after: string | undefined;
    let tip: string | undefined;
    do {
      const page = await store.readRecordPage({ address, after, order: "desc", limit: 8 });
      tip ??= page.data[0]?.sequence ?? "0";
      const end = `a:${tip}:end`;
      for (const { sequence, record } of page.data) {
        if (sequence === seenThrough) return { end, sequence, text: "" };
        if (isCheckpointRecord(record)) {
          return { end, sequence, text: lastAssistantText(reduceHistory([record]).messages) };
        }
        if (record.type === "context.append_message" && record.message.role === "assistant") {
          return { end, sequence, text: lastAssistantText([record.message]) };
        }
      }
      after = page.next;
    } while (after);
    return { end: `a:${tip}:end`, sequence: "0", text: "" };
  };
  return {
    async snapshot(maxBytes) {
      const { end, text } = await latest();
      const bytes = Buffer.from(text);
      const window = bytes.subarray(Math.max(0, bytes.length - limit(maxBytes)));
      const tail = window.subarray(utf8AlignStart(window));
      return { content: tail.toString("utf8"), contentBytes: tail.length, sizeBytes: bytes.length,
        truncated: tail.length < bytes.length, nextCursor: end };
    },
    async read(cursor, maxBytes) {
      const length = deltaLimit(maxBytes);
      const match = cursor === undefined ? null : /^a:(0|[1-9]\d{0,18}):(end|\d{1,16})$/.exec(cursor);
      if (cursor !== undefined && !match) throw new Error("Invalid conversation output cursor");
      const { end, sequence, text } = await latest(match?.[2] === "end" ? match[1] : undefined);
      const replace = match?.[1] !== sequence;
      if (!replace && match?.[2] === "end") {
        return { content: "", nextCursor: end, followable: true, replace: false, hasMore: false };
      }
      const start = replace ? 0 : Number(match?.[2]);
      const bytes = Buffer.from(text);
      if (start > bytes.length || utf8ContinuationByte(bytes[start] ?? 0)) throw new Error("Invalid conversation output offset");
      const window = bytes.subarray(start, start + length);
      const n = utf8AlignEnd(window);
      const hasMore = start + n < bytes.length;
      return { content: window.toString("utf8", 0, n), followable: true, replace, hasMore,
        nextCursor: hasMore ? `a:${sequence}:${start + n}` : end };
    },
  };
}

export function snapshotOutput(current: () => Promise<string | undefined>): TaskOutputSource {
  return {
    async snapshot(maxBytes) { return textSnapshot((await current()) ?? "", limit(maxBytes)); },
    async read() { return { content: "", followable: false, nextCursor: "" }; },
  };
}

/** Only an active follower schedules reads. A slow backend never accumulates timer
 * callbacks and completion always gets one last read after the producer drains. */
export function observable(source: TaskOutputSource, running: () => boolean): TaskOutputSource {
  return {
    ...source,
    follow(cursor, listener) {
      let stopped = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let pending: Promise<void>;
      const tick = async () => {
        const live = running();
        let delay = 1000;
        try {
          const page = await source.read(cursor, 64 * 1024);
          if (stopped || !page.followable) return;
          if (page.content || page.replace) listener(page);
          cursor = page.nextCursor;
          if (page.hasMore) delay = 0;
          else if (!live) return;
        } catch {
          if (!live) return;
        }
        if (!stopped) {
          timer = setTimeout(() => { pending = tick(); }, delay);
          timer.unref?.();
        }
      };
      pending = tick();
      return { async stop() { stopped = true; clearTimeout(timer); await pending; } };
    },
  };
}
