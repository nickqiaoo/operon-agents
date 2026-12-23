import { posix, win32 } from "node:path";
import { z } from "zod";
import { defineTool } from "../define.ts";
import { ToolAccesses, type ToolFileAccess } from "../access.ts";
import { ToolResultBuilder } from "../support/result-builder.ts";
import { matchesBashRule } from "../support/bash-rule-match.ts";
import { extractBashPaths } from "../support/bash-paths.ts";
import { destructiveWarning } from "../support/bash-destructive.ts";
import { escapeRuleSubjectLiteral } from "../support/rule-match.ts";
import type { Environment } from "../environment.ts";
import { nonInteractiveShellEnv } from "../shell-env.ts";
import type { CommandStarter } from "../background.ts";
import { CommandBackgroundTask, type CommandOutcome } from "../command-task.ts";
import type { ExecutionPolicy, Tool, ToolResult, ToolRunContext, ToolTaskResponse } from "../types.ts";
import { prepareBackgroundLog } from "../task-log.ts";
export { prepareBackgroundLog } from "../task-log.ts";

const MS_PER_SECOND = 1000;
// 60s was short enough that builds and test suites routinely needed an explicit
// `timeout`, and each guess that came in low cost a full re-run.
const DEFAULT_TIMEOUT_S = 120;
const MAX_TIMEOUT_S = 10 * 60;
/** How long a foreground command must last before the user is offered "move to background". */
const OFFER_DETACH_AFTER_MS = 2_000;

const BashInput = z.object({
  command: z.string().min(1, "Command cannot be empty.").describe("The command to execute."),
  cwd: z
    .string()
    .optional()
    .describe("The working directory in which to run the command. When omitted, the command runs in the session's working directory."),
  timeout: z
    .number()
    .int()
    .positive()
    .max(MAX_TIMEOUT_S)
    .optional()
    .describe(`Optional: how many seconds to wait for the command. One still running then is moved to the background, not stopped. Default ${String(DEFAULT_TIMEOUT_S)}s, max ${String(MAX_TIMEOUT_S)}s.`),
  run_in_background: z.boolean().optional().describe("Whether to run the command as a background task."),
});

type BashInput = z.infer<typeof BashInput>;

function bashDescription(mode: ExecutionPolicy["commands"]): string {
  return [
    "Execute a shell command. Use this for shell semantics — pipes, env, processes, git, package managers, build/test runners, anything genuinely shell-specific or multi-step.",
    "",
    "**Translate these to a dedicated tool instead:**",
    "- `cat` / `head` / `tail` (known path) -> `Read`",
    "- `sed` / `awk` (in-place edit) -> `Edit`",
    "- `echo > file` / `cat <<EOF` -> `Write`",
    "- `find` / recursive `ls` to locate files by name pattern -> `Glob` (plain `ls <known-directory>` is fine for listing a directory)",
    "- `grep` / `rg` (search file contents) -> `Grep`",
    "- `echo` / `printf` (talk to the user) -> just output text directly",
    "",
    "The dedicated tools render in the per-tool permission UI and keep raw stdout out of the conversation; that is why they are worth reaching for whenever one fits.",
    "",
    "**Output:**",
    "The stdout and stderr will be combined and returned as a string. The output may be truncated if it is too long. If the command failed, the output will end with a `Command failed with exit code: N` line stating the non-zero exit code.",
    "",
    ...(mode !== "foreground" ? ["If `run_in_background=true`, the command will be started as a background task and this tool will return a task ID instead of waiting for command completion. You will be notified as soon as it completes — between your tool calls if you are still working, or in a new turn if you have finished — so do not poll it. Read its output_log with Read when you need the output, and use BackgroundStop(task_id) only if the task must be cancelled. After starting a background task, keep working on something else or return control to the user instead of waiting on it."] : []),
    "",
    "**Waiting:**",
    "- Do not sleep between commands that can run immediately — just run them.",
    ...(mode === "local" ? [`- A foreground command that is still running when its \`timeout\` passes (default ${String(DEFAULT_TIMEOUT_S)}s, max ${String(MAX_TIMEOUT_S)}s) is NOT stopped: it keeps running as a background task, and you get its task ID and output_log exactly as with \`run_in_background\`. Do not run the command again; use BackgroundStop if you no longer need it. If background tasks are unavailable, all slots are occupied, or the call is made from inside a program, the command is stopped at the deadline.`] : []),
    ...(mode !== "foreground" ? ["- To be told when a long-running command finishes, use `run_in_background` — also for one meant to run forever, such as a server. No sleep needed."] : []),
    ...(mode === "local" ? ["- To be told each time something happens in a running process (an ERROR line in a log, a CI step finishing, a file changing), use the Monitor tool: each line its command prints is a notification. For a single \"tell me when it is ready\", use `run_in_background` with a command that exits when the condition holds, e.g. `until grep -q \"Ready\" dev.log; do sleep 0.5; done`."] : []),
    ...(mode === "local" ? ["- A foreground command that starts with `sleep N` (N ≥ 2) is blocked when Monitor is available. If you need a short delay (rate limiting, deliberate pacing), keep it under 2 seconds."] : []),
    "- Do not retry failing commands in a sleep loop — diagnose the root cause.",
    "",
    "**Guidelines for safety and security:**",
    "- Each shell tool call will be executed in a fresh shell environment. The shell variables, current working directory changes, and the shell history is not preserved between calls.",
    "- Do not use this tool for interactive commands.",
    "- Commands get no terminal and stdin is empty, so nothing can answer a prompt. Never use interactive flags such as `git rebase -i` or `git add -i`; pass input up front instead (`--yes`/`-y`, `printf 'y\\n' | command`).",
    "- Avoid using `..` to access files or directories outside of the working directory.",
    "- Avoid modifying files outside of the working directory unless explicitly instructed to do so.",
    "- Never run commands that require superuser privileges unless explicitly instructed to do so.",
    "",
    "**Guidelines for efficiency:**",
    "- For multiple related commands, use `&&` to chain them in a single call, e.g. `cd /path && ls -la`",
    "- Use `;` to run commands sequentially regardless of success/failure",
    "- Use `||` for conditional execution (run second command only if first fails)",
    "- Use pipe operations (`|`) and redirections (`>`, `>>`) to chain input and output between commands",
    "- Always quote file paths containing spaces with double quotes (e.g., cd \"/path with spaces/\")",
    "- Compose multi-step logic in a single call with `if` / `case` / `for` / `while` control flows.",
    ...(mode !== "foreground" ? ["- Prefer `run_in_background=true` for long-running builds, tests, watchers, or servers when you need the conversation to continue before the command finishes."] : []),
    "",
    "**Commands available:**",
    "The following common command categories are usually available. Availability still depends on the host, so when in doubt run `which <command>` first to confirm a command exists before relying on it.",
    "- Navigation and inspection: `ls`, `pwd`, `cd`, `stat`, `file`, `du`, `df`, `tree`",
    "- File and directory management: `cp`, `mv`, `rm`, `mkdir`, `touch`, `ln`, `chmod`, `chown`",
    "- Text and data processing: `wc`, `sort`, `uniq`, `cut`, `tr`, `diff`, `xargs`",
    "- Archives and compression: `tar`, `gzip`, `gunzip`, `zip`, `unzip`",
    "- Networking and transfer: `curl`, `wget`, `ping`, `ssh`, `scp`",
    "- Version control: `git`",
    "- Process and system: `ps`, `kill`, `top`, `env`, `date`, `uname`, `whoami`",
    "- Language and package toolchains: `node`, `npm`, `pnpm`, `yarn`, `python`, `pip` (use whichever the project actually relies on)",
  ].join("\n");
}

function normalizeTimeoutMs(timeout: number | undefined): number {
  return Math.min(timeout ?? DEFAULT_TIMEOUT_S, MAX_TIMEOUT_S) * MS_PER_SECOND;
}

function buildBashTool(mode: ExecutionPolicy["commands"]): Tool {
  const timed = BashInput.extend({ timeout: BashInput.shape.timeout.describe("Seconds before a foreground command is stopped. Default 120, maximum 600.") });
  return defineTool({
    name: "Bash",
    environmentScoped: true,
    description: bashDescription(mode),
    parameters: mode === "local" ? BashInput : mode === "remote" ? timed : timed.omit({ run_in_background: true }).strict(),
    // The command is the only security-relevant field; cwd/timeout/background don't change
    // what the action does — so the projection is just `input.command`.
    toAutoApprovalInput: (args) => args.command,
    resolve(args: BashInput, ctx) {
      const preview = args.command.length > 50 ? `${args.command.slice(0, 50)}…` : args.command;
      return {
        // What the command is read to touch. Best-effort by nature (see bash-paths.ts): this is
        // what lets the sensitive-file / git-control-path / write-outside-cwd policies see a Bash
        // call at all, which they otherwise skip entirely for want of anything to inspect.
        accesses: commandAccesses(args, ctx.environment),
        // `warning` is advisory only — nothing branches on it. It rides on the plan so whatever
        // renders the approval can show the caller why this command deserves a second look.
        display: {
          title: `Running: ${preview}`,
          command: args.command,
          ...(destructiveWarning(args.command) !== undefined ? { warning: destructiveWarning(args.command) } : {}),
        },
        approvalRule: `Bash(${escapeRuleSubjectLiteral(args.command)})`,
        matchesRule: (ruleArgs) => matchesBashRule(ruleArgs, args.command),
        run: (runCtx) => execute(args, runCtx),
      };
    },
  });
}

const variants = {
  local: buildBashTool("local"), remote: buildBashTool("remote"), foreground: buildBashTool("foreground"),
};
export const bashTool: Tool = { ...variants.local, forExecution: policy => variants[policy.commands] };

/**
 * File accesses the command is read to perform, as absolute paths.
 *
 * Absolute matters: the policies compare against cwd with `isWithinDirectory`, and a bare
 * `notes.txt` would compare false and be reported as an out-of-workspace write. `~` is expanded
 * for the same reason. Anything that cannot be resolved is dropped rather than guessed at —
 * see bash-paths.ts on why silence is the correct failure mode here.
 */
export function commandAccesses(args: { readonly command: string; readonly cwd?: string }, environment: Environment): ToolAccesses {
  const found = extractBashPaths(args.command);
  if (found.length === 0) return ToolAccesses.none();

  const pathClass = environment.pathClass();
  const base = args.cwd ?? environment.getcwd();
  let home: string | undefined;
  try {
    home = environment.gethome();
  } catch {
    home = undefined;
  }

  const accesses: ToolFileAccess[] = [];
  const seen = new Set<string>();
  for (const entry of found) {
    const absolute = toAbsolute(entry.path, base, home, pathClass);
    if (absolute === undefined) continue;
    const key = `${entry.operation}:${absolute}`;
    if (seen.has(key)) continue;
    seen.add(key);
    accesses.push({ kind: "file", operation: entry.operation, path: absolute });
  }
  return accesses;
}

function toAbsolute(path: string, base: string, home: string | undefined, pathClass: "posix" | "win32"): string | undefined {
  const p = pathClass === "win32" ? win32 : posix;
  let value = path;
  if (value === "~" || value.startsWith("~/")) {
    if (home === undefined || home.length === 0) return undefined;
    value = value === "~" ? home : p.join(home, value.slice(2));
  }
  // A `~user` form names someone else's home, which we cannot resolve without the passwd db.
  if (value.startsWith("~")) return undefined;
  if (p.isAbsolute(value)) return p.normalize(value);
  if (!p.isAbsolute(base)) return undefined;
  return p.normalize(p.join(base, value));
}

/** The invocation every bash run shares, foreground or background. No timeout: a foreground run is
 *  bounded by its call's deadline, a background one not at all. */
export function commandStarter(environment: Environment, effectiveCwd: string, command: string, logPath?: string, stderrFile?: string): CommandStarter {
  return async ({ signal, onOutput, onStart }) => {
    const handle = await environment.commands.start(command, {
      cwd: effectiveCwd,
      env: nonInteractiveShellEnv({ shellPath: environment.osInfo.shellPath }),
      outputFile: logPath, stderrFile, retainOutput: false,
      onStdout: onOutput, onStderr: stderrFile ? undefined : onOutput,
    });
    let stopped: Promise<boolean> | undefined;
    const abort = () => { stopped ??= handle.kill(); };
    signal.addEventListener('abort', abort);
    if (signal.aborted) abort();
    try {
      await onStart?.(handle);
      const result = await handle.wait();
      const terminated = await stopped ?? false;
      return { ...result, timedOut: false, truncated: false, terminated };
    } finally { signal.removeEventListener('abort', abort); }
  };
}

async function execute(args: BashInput, ctx: ToolRunContext): Promise<ToolResult> {
  const { environment, signal, background, address: parentAddress, toolCallId, nested, output } = ctx;
  if (signal.aborted) return errorResult("Aborted before command started");
  if (args.command.length === 0) return errorResult("Command cannot be empty.");

  const isWindowsBash = environment.osInfo.osKind === "Windows";
  const command = isWindowsBash ? rewriteWindowsNullRedirect(args.command) : args.command;

  // Claude Code's rule: a foreground command that opens with a real sleep is someone waiting by
  // hand. It holds the turn and learns nothing a notification would not have told it. Only where
  // the alternatives exist — a background run that notifies, a Monitor that streams.
  if (!args.run_in_background && background?.spawnMonitor !== undefined) {
    const sleep = leadingSleep(args.command);
    if (sleep !== undefined) {
      return errorResult(
        `Blocked: ${sleep}. To wait for a condition, use Monitor with an until-loop (e.g. \`until <check>; do sleep 2; done\`). To wait for a command you started, use run_in_background: true. Do not chain shorter sleeps to work around this block.`,
      );
    }
  }

  if (args.run_in_background) {
    if (background === undefined) {
      return errorResult("Background execution is not available for this agent (Task tools not enabled).");
    }
    // Redirect output to an Environment log file: the OS captures the stream (survives this
    // process; detached commands keep logging), and the file — not process memory — is
    // the output's home. The ack carries the path so it stays readable across restarts.
    let logPath: string;
    try {
      logPath = await prepareBackgroundLog(environment);
    } catch (error) {
      return errorResult(error instanceof Error ? error.message : String(error));
    }
    const preview = args.command.length > 50 ? `${args.command.slice(0, 50)}…` : args.command;
    const taskId = background.submitCommand
      ? await background.submitCommand(environment, command, args.cwd ?? environment.getcwd(), logPath, parentAddress, toolCallId)
      : background.spawnCommand(commandStarter(environment, args.cwd ?? environment.getcwd(), command, logPath), args.command, `bash: ${preview}`, {
      logPath,
      environment,
      ...(parentAddress !== undefined ? { parentAddress } : {}),
      ...(toolCallId !== undefined ? { toolCallId } : {}),
    });
    return {
      content: [
        {
          type: "text",
          text:
            `Started background task ${taskId}.\n` +
            `output_log: ${logPath}\n` +
            "You will be notified when it completes — do not poll it. Read the output log with Read when you need it, and use BackgroundStop(task_id) to stop the task." +
            " The output log file stays readable even after this session's process exits.",
        },
      ],
    };
  }

  const timeoutMs = normalizeTimeoutMs(args.timeout);

  // Where a command can become a task it is file-backed from its first byte, whatever the backend:
  // moving it then changes who waits for it and never has to migrate a running pipe into memory.
  let logPath: string | undefined;
  if (background?.localTaskHost !== undefined) {
    try {
      logPath = await prepareBackgroundLog(environment);
    } catch {
      // An environment that cannot host the log (unwritable home, quota) still runs the command
      // over a pipe; it just cannot be moved to the background.
    }
  }

  const preview = args.command.length > 50 ? `${args.command.slice(0, 50)}…` : args.command;
  const builder = new ToolResultBuilder();
  const task = new CommandBackgroundTask(
    commandStarter(environment, args.cwd ?? environment.getcwd(), command, logPath),
    args.command,
    `bash: ${preview}`,
    { logPath, environment, parentAddress, toolCallId },
  );

  let response: ToolTaskResponse<CommandOutcome>;
  try {
    response = await ctx.runTask({
      detachable: logPath !== undefined,
      offerAfterMs: OFFER_DETACH_AFTER_MS,
      // A program awaiting this call would take "moved to background" for the command's output.
      deadline: { ms: timeoutMs, then: nested === true ? "stop" : "detach-or-stop" },
      output: { kind: "existing" },
      run: (_attached, stop) => task.run(stop, (chunk) => {
        builder.write(chunk);
        output.tryWrite(chunk);
      }),
      adapter: () => task,
    });
  } catch (error) {
    return errorResult(error instanceof Error ? error.message : String(error));
  }

  const label = timeoutMs % 1000 === 0 ? `${String(timeoutMs / 1000)}s` : `${String(timeoutMs)}ms`;
  if (response.kind === "detached") {
    return {
      content: [
        {
          type: "text",
          text:
            (response.reason === "timeout"
              ? `Command still running after ${label}; moved to background task ${response.taskId}. It was not stopped.\n`
              : `Moved to background task ${response.taskId} by the user.\n`) +
            (logPath !== undefined ? `output_log: ${logPath}\n` : "") +
            "You will be notified when it completes — do not poll it." +
            (logPath !== undefined ? " Read the output log with Read when you need it; it stays readable even after this session's process exits." : "") +
            " Use BackgroundStop(task_id) to stop it.",
        },
      ],
      details: { movedToBackground: true, backgroundTaskId: response.taskId },
    };
  }

  const outcome = response.value;
  // Include the file location only when the preview did not deliver the full command output.
  const overflow = logPath && (builder.truncated || outcome.outputIncomplete)
    ? `\n${outcome.outputIncomplete ? "Output preview unavailable or incomplete" : "Output truncated"}. The full output was written to ${logPath} — use Read to inspect it.`
    : "";
  // Said plainly when the backend could not confirm the stop: the model must not assume a
  // server or build it just "killed" is gone and start another on the same port or files.
  const survivor = outcome.stillRunning === true ? ". The command could not be confirmed stopped and may still be running." : "";
  switch (outcome.status) {
    case "completed":
      return builder.ok(`Command executed successfully.${overflow}`);
    case "killed":
      if (!response.timedOut) return builder.error(`Interrupted by user${survivor}${overflow}`, { brief: "Interrupted by user" });
      return builder.error(`Command killed by timeout (${label})${survivor}${overflow}`, { brief: `Killed by timeout (${label})` });
    case "failed": {
      const code = outcome.exitCode === null ? "unknown" : String(outcome.exitCode);
      if (builder.nChars === 0) builder.write(`Process exited with code ${code}`);
      return builder.error(`Command failed with exit code: ${code}.${overflow}`, { brief: `Failed with exit code: ${code}` });
    }
  }
}

export function shellQuote(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}

const WINDOWS_NUL_REDIRECT = /(\d?&?>+\s*)[Nn][Uu][Ll](?=\s|$|[|&;)\n])/g;

function rewriteWindowsNullRedirect(command: string): string {
  return command.replace(WINDOWS_NUL_REDIRECT, "$1/dev/null");
}

function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/** Leading waits of two seconds or longer belong in Monitor when it is available. */
export function leadingSleep(command: string): string | undefined {
  const match = /^\s*(sleep\s+(\d+(?:\.\d+)?)([smhd]?))(?=\s|[;&|]|$)/.exec(command);
  if (!match) return undefined;
  const unit = match[3] ?? '';
  const seconds = Number(match[2]) * (unit === 'm' ? 60 : unit === 'h' ? 3600 : unit === 'd' ? 86400 : 1);
  return seconds >= 2 ? match[1] : undefined;
}
