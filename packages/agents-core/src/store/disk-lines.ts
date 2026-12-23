import { open, type FileHandle } from "node:fs/promises";

export interface StoredDiskRecord {
  readonly sequence: string;
  readonly record: Record<string, unknown>;
}

const BLOCK = 32 * 1024;

async function block(file: FileHandle, offset: number, length: number): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await file.read(bytes, read, length - read, offset + read);
    if (!bytesRead) throw new Error("Session log truncated while reading a page");
    read += bytesRead;
  }
  return bytes;
}

/** Narrow a cold cursor to a range of whole lines. Sequences may have gaps across
 * shards. If no complete line fits in the probe, continue with the streaming reader. */
async function seek(file: FileHandle, size: number, cursor: bigint, desc: boolean): Promise<number> {
  let low = 0, high = size;
  while (high - low > 4 * BLOCK) {
    const mid = Math.floor((low + high) / 2);
    const probe = await block(file, mid, BLOCK);
    const start = probe.indexOf(10) + 1;
    const end = probe.indexOf(10, start);
    if (!start || end <= start) break;
    const row = decode(probe.toString("utf8", start, end), false, "cursor probe");
    if (!row) break;
    if (BigInt(row.sequence) < cursor) low = mid + start;
    else high = mid + end + 1;
  }
  return desc ? high : low;
}

/** Split on LF bytes before decoding UTF-8. A large line is joined once even when
 * it spans many blocks. Only an unterminated final line can be a torn write. */
async function* lines(file: FileHandle, start: number, end: number, desc: boolean) {
  let fragments: Buffer[] = [];
  function finish(part: Buffer): string {
    if (!fragments.length) return part.toString("utf8");
    fragments.push(part);
    const line = Buffer.concat(desc ? fragments.reverse() : fragments);
    fragments = [];
    return line.toString("utf8");
  }
  while (start < end) {
    const length = Math.min(BLOCK, end - start);
    const bytes = await block(file, desc ? end - length : start, length);
    if (desc) {
      end -= length;
      let right = length;
      while (right > 0) {
        const newline = bytes.lastIndexOf(10, right - 1);
        if (newline < 0) break;
        yield { line: finish(bytes.subarray(newline + 1, right)), tail: false, offset: end + newline + 1 };
        right = newline;
      }
      fragments.push(bytes.subarray(0, right));
    } else {
      start += length;
      let left = 0;
      for (let newline = bytes.indexOf(10); newline >= 0; newline = bytes.indexOf(10, left)) {
        yield { line: finish(bytes.subarray(left, newline)), tail: false };
        left = newline + 1;
      }
      fragments.push(bytes.subarray(left));
    }
  }
  yield { line: finish(Buffer.alloc(0)), tail: !desc, offset: desc ? start : undefined };
}

/** Called under the append lock, before allocating a sequence or recording a byte offset.
 * Reverse splitting gives us the exact byte boundary even for a partial UTF-8 character. */
export async function repairLogTail(path: string): Promise<void> {
  let file: FileHandle;
  try {
    file = await open(path, "r+");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    const { size } = await file.stat();
    for await (const { line, offset } of lines(file, 0, size, true)) {
      if (offset === undefined || offset === size) return;
      if (decode(line, true, path)) await file.write("\n", size);
      else await file.truncate(offset);
      return;
    }
  } finally {
    await file.close();
  }
}

export async function* readLogWindow(path: string, desc: boolean, cursor?: bigint): AsyncIterable<StoredDiskRecord> {
  let file: FileHandle;
  try {
    file = await open(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    const { size } = await file.stat();
    const edge = cursor === undefined ? (desc ? size : 0) : await seek(file, size, cursor, desc);
    let first = true;
    for await (const { line, tail } of lines(file, desc ? 0 : edge, desc ? edge : size, desc)) {
      const row = decode(line, tail || (desc && first && edge === size), path);
      first = false;
      if (row && (cursor === undefined || (desc ? BigInt(row.sequence) < cursor : BigInt(row.sequence) > cursor))) yield row;
    }
  } finally {
    await file.close();
  }
}

function decode(line: string, tail: boolean, location: string): StoredDiskRecord | undefined {
  if (!line || line === "\r") return;
  try {
    const parsed = JSON.parse(line) as Partial<StoredDiskRecord>;
    if (typeof parsed.sequence !== "string" || !/^[1-9]\d*$/.test(parsed.sequence) || !isRecord(parsed.record)) {
      throw new Error("invalid stored record envelope");
    }
    return { sequence: parsed.sequence, record: parsed.record };
  } catch (error) {
    // A missing final LF can accompany an interrupted JSON write. A complete
    // JSON value with a bad envelope is corruption, even at the end of a file.
    if (tail && error instanceof SyntaxError) return;
    throw new Error(`log.jsonl: corrupted line ${location}: ${String(error)}`, { cause: error });
  }
}

export function* parseLogLines(raw: string, filePath: string): Iterable<StoredDiskRecord> {
  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const row = decode(lines[i]!, i === lines.length - 1, `${i + 1} in ${filePath}`);
    if (row) yield row;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
