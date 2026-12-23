import { normalize } from "node:path";
import type { Environment } from "../environment.ts";
import type { PathClass } from "../policies/path-access.ts";
import type { ToolResult } from "../types.ts";
import { rgUnavailableMessage } from "./rg-locator.ts";

/**
 * One ripgrep invocation, run on the given environment (local / ssh / sandbox) through
 * `environment.run`. The Grep and Glob tools share this so their handling of a search that
 * runs too long or prints too much stays identical.
 *
 * Timeout, output capping and cancellation are stated as INTENT and fulfilled by the
 * backend natively — local spawn + signals, a vendor's `timeoutMs` + `kill(pid)`. This
 * used to be assembled here out of a raw process handle's POSIX machinery, which only
 * local backends implement honestly: on a sandbox the SIGTERM→SIGKILL escalation went
 * nowhere and the cap only trimmed output that had already been transferred. Backends
 * that still cannot stop a command now say so via `terminated`, instead of the tool
 * assuming it worked.
 *
 * EAGAIN retry policy is left to the caller (each tool decides whether to re-run
 * single-threaded), so this stays a single-shot primitive.
 */
export interface RipgrepRunResult {
  /**
   * `undefined` when the run has no meaningful exit status — it was killed on timeout, or
   * the backend could not confirm completion. Callers must not read that as success.
   */
  readonly exitCode: number | undefined;
  readonly stdoutText: string;
  readonly stderrText: string;
  /** Output hit the cap and was cut — the last record may be severed. */
  readonly truncated: boolean;
  readonly timedOut: boolean;
  /**
   * Whether ripgrep was actually stopped when the timeout demanded it. `false` means the
   * backend could only walk away and the search may still be burning sandbox CPU — worth
   * saying out loud rather than hiding.
   */
  readonly terminated: boolean;
}

export type RipgrepRunOutcome =
  | { readonly kind: "result"; readonly result: RipgrepRunResult }
  | { readonly kind: "aborted" }
  | { readonly kind: "exec-error"; readonly error: unknown; readonly isEnoent: boolean };

export interface RipgrepRunOptions {
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  /**
   * Working directory for the ripgrep process. Callers that pass a relative search target
   * need this, and Glob needs the relative target: `--glob` is matched against the paths
   * ripgrep PRINTS, so an absolute target makes every glob containing a `/` (`src/**\/*.ts`)
   * anchor against `/abs/root/src/...` and match nothing.
   */
  readonly cwd?: string;
}

/**
 * Wording for a timeout, honest about whether the backend could actually stop ripgrep.
 * A backend that can only walk away leaves the search running on the remote environment —
 * the model should hear that instead of being told the search "timed out" as if it were
 * cleanly cancelled. Phrasing only: no caller branches on it.
 */
export function stillRunningNote(terminated: boolean): string {
  return terminated ? "" : " (the search could not be stopped and may still be running)";
}

export async function runRipgrep(
  environment: Environment,
  rgArgs: readonly string[],
  signal: AbortSignal,
  options: RipgrepRunOptions,
): Promise<RipgrepRunOutcome> {
  if (signal.aborted) return { kind: "aborted" };

  let result;
  try {
    result = await environment.commands.run(rgArgs, {
      timeoutMs: options.timeoutMs,
      maxOutputBytes: options.maxOutputBytes,
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      signal,
    });
  } catch (error) {
    const isEnoent =
      error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
    return { kind: "exec-error", error, isEnoent };
  }

  if (signal.aborted) return { kind: "aborted" };

  return {
    kind: "result",
    result: {
      exitCode: result.exitCode,
      stdoutText: result.stdout,
      stderrText: result.stderr,
      truncated: result.truncated,
      timedOut: result.timedOut,
      terminated: result.terminated,
    },
  };
}

/** What a run that produced no search result means to the caller, or null when ripgrep ran. */
export function ripgrepFailure(toolName: string, outcome: RipgrepRunOutcome): ToolResult | null {
  if (outcome.kind === "result") return null;
  const text =
    outcome.kind === "aborted" ? `${toolName} aborted`
    : outcome.isEnoent ? rgUnavailableMessage(outcome.error)
    : outcome.error instanceof Error ? outcome.error.message
    : String(outcome.error);
  return { content: [{ type: "text", text }], isError: true };
}

/** ripgrep could not spawn its threads; the same search single-threaded may still work. */
export function ripgrepRanOutOfThreads(result: RipgrepRunResult): boolean {
  // No exit code means the run was cut short, not that rg failed to spawn threads — a
  // retry would just hit the same timeout.
  if (result.exitCode === undefined || result.exitCode === 0 || result.exitCode === 1 || result.timedOut) return false;
  return result.stderrText.includes("os error 11") || result.stderrText.includes("Resource temporarily unavailable");
}

export function stripTrailingCarriageReturn(value: string): string {
  return value.endsWith("\r") ? value.slice(0, -1) : value;
}

/** Output lines without their terminators; trailing blank lines are dropped. */
export function splitRgLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  while (lines.length > 0 && lines.at(-1) === "") lines.pop();
  return lines.map(stripTrailingCarriageReturn);
}

/** `action` completes "Failed to …". The summary is ripgrep's own `error:` line, else its last one. */
export function formatRipgrepError(
  action: string,
  exitCode: number,
  stderrText: string,
  cappedAtBytes: number | undefined,
): string {
  const stderr = stderrText.trim();
  if (stderr.length === 0) return `Failed to ${action}: ripgrep exited with code ${String(exitCode)}`;
  const messages = splitRgLines(stderr).map((line) => line.trim()).filter((line) => line.length > 0);
  const summary = messages.findLast((line) => line.toLowerCase().startsWith("error:")) ?? messages.at(-1) ?? "ripgrep error";
  const lines = [`Failed to ${action}: ${summary}`, "", "ripgrep stderr:", stderr];
  if (cappedAtBytes !== undefined) lines.push(`[output truncated at ${String(cappedAtBytes)} bytes]`);
  return lines.join("\n");
}

/** `candidate` relative to `base` when it lies under it, else normalized as it is. */
export function relativizeIfUnder(candidate: string, base: string, pathClass: PathClass): string {
  const normCandidate = normalize(candidate);
  const normBase = normalize(base);
  const comparableCandidate = pathClass === "win32" ? normCandidate.toLowerCase() : normCandidate;
  const comparableBase = pathClass === "win32" ? normBase.toLowerCase() : normBase;
  if (comparableCandidate === comparableBase) return ".";
  const prefix = comparableBase.endsWith("/") ? comparableBase : comparableBase + "/";
  return comparableCandidate.startsWith(prefix) ? normCandidate.slice(prefix.length) : normCandidate;
}
