import type { Environment } from "operon-agents-core";

/**
 * Read a byte WINDOW of a remote file without transferring the rest.
 *
 * Neither vendor's file API takes a byte range, so the window is cut on the far side and
 * only that much comes back. The bytes ride home base64-encoded because `run` hands back
 * `stdout` as a STRING — raw binary through that path would be mangled by UTF-8 decoding,
 * and both callers (a media header sniff, a log follower) are binary reads.
 *
 * `tail -c +N` is 1-indexed, so a 0-based offset becomes `N = offset + 1`; at offset 0 it is
 * a pass-through, which keeps one command shape for every case.
 *
 * An unavailable window returns `undefined`. Task readers require a bounded window.
 * Ordinary small-file reads can still use the provider's full-file API.
 */
/** Apply a byte range to bytes already in hand — the fallback path's share of the contract. */
export function sliceRange(bytes: Buffer, range?: { readonly offset?: number; readonly length?: number }): Buffer {
  if (range === undefined) return bytes;
  const offset = Math.max(0, Math.trunc(range.offset ?? 0));
  return range.length === undefined ? bytes.subarray(offset) : bytes.subarray(offset, offset + Math.max(0, Math.trunc(range.length)));
}

export async function readWindowViaShell(
  environment: Environment,
  absPath: string,
  range: { readonly offset?: number; readonly length?: number },
): Promise<Buffer | undefined> {
  const offset = Math.max(0, Math.trunc(range.offset ?? 0));
  const length = range.length === undefined ? undefined : Math.max(0, Math.trunc(range.length));
  if (length === 0) return Buffer.alloc(0);
  const cut = length === undefined ? "" : ` | head -c ${String(length)}`;
  // The path goes through `$0` rather than string interpolation, so no quoting scheme has to
  // be trusted with a filename containing quotes, spaces or newlines. The numbers are ours.
  // sh reports only the final command's status in a pipeline. Refuse a false EOF
  // when an earlier utility is missing, or when opening the log itself failed.
  const check = `[ -f "$0" ] && [ -r "$0" ] && command -v tail >/dev/null${cut ? " && command -v head >/dev/null" : ""} || exit 1`;
  const result = await environment
    .commands.run(["sh", "-c", `${check}; tail -c +${String(offset + 1)} -- "$0"${cut} | base64`, absPath])
    .catch(() => undefined);
  if (result === undefined || result.exitCode !== 0 || result.truncated) return undefined;
  // base64(1) wraps its output; strip every kind of whitespace before decoding.
  const encoded = result.stdout.replace(/\s+/g, "");
  if (encoded.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return;
  const bytes = Buffer.from(encoded, "base64");
  if (length !== undefined && bytes.length > length) return;
  return bytes;
}
