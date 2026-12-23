import type { Environment, CommandHandle, RunCommandResult } from "./environment.ts";
import type { ToolResult } from "./types.ts";
import type { BackgroundTask } from "./background-task.ts";
import type { OutputBudget } from "./execution/tool-output.ts";
import type { SessionStore } from "../store/store.ts";

/** Start a command and report its result. onStart exposes its handle before waiting so
 * task owners can persist identity; onOutput is an optional live observation. */
export type CommandStarter = (opts: {
  readonly signal: AbortSignal;
  readonly onStart?: (handle: CommandHandle) => void | Promise<void>;
  /** Optional foreground observer. A redirected process can outlive this subscription. */
  readonly onOutput?: (chunk: string) => void;
}) => Promise<RunCommandResult>;

export interface QuestionSpawnOptions {
  readonly questionCount: number;
  readonly parentAddress?: string;
  readonly toolCallId?: string;
}

export interface ProcessSpawnOptions {
  /** The Environment file the process's output is redirected to (its durable work product);
   *  set together with `environment` so the task can read it back on demand. */
  readonly logPath?: string;
  readonly environment?: Environment;
  /** Parent conversation line. Namespaces `toolCallId`, which is not globally unique. */
  readonly parentAddress?: string;
  /** The tool call that started this command. Carried onto the settle notification so a UI can
   *  reattach the completion to the card that spawned it — the two are otherwise unrelated
   *  events separated by however long the command ran. */
  readonly toolCallId?: string;
}

/** A Monitor's timing knobs. Defaults are Claude Code's; tests shrink them. */
export interface MonitorTiming {
  /** Lines arriving within this window of the first become one notice. */
  readonly batchMs?: number;
  /** Token bucket: notices allowed in a burst, and how often one more is earned. */
  readonly bucketCapacity?: number;
  readonly bucketRefillMs?: number;
  /** Suppression lasting this long without a break stops the monitor. */
  readonly sustainedSuppressionMs?: number;
}

export interface MonitorSpawnOptions {
  readonly environment: Environment;
  /** The command's stdout: the event stream, and the task's output file. */
  readonly logPath: string;
  /** The command's stderr. Kept for `Read`; never an event. */
  readonly stderrPath: string;
  /** The watch's deadline. The monitor is stopped and reports expiry when it passes. */
  readonly timeoutMs: number;
  readonly parentAddress?: string;
  readonly toolCallId?: string;
  readonly timing?: MonitorTiming;
  readonly now?: () => number;
}

export type DetachResult =
  | { moved: true; taskId: string }
  | { moved: false; reason: "capacity" | "unavailable" | "output" | "input" | "failed" };

/** What the background side receives with a running call: its stop switch and its output. */
export interface TaskAdoption {
  readonly owner: AbortController;
  readonly commit: (id: string) => void;
  readonly outputStatus: { readonly incomplete: boolean };
}

export interface DetachOffer {
  request(): Promise<DetachResult>;
}

/** A reservation is invisible to task readers until the transfer has committed. */
export interface LocalTaskHost {
  readonly outputBudget: OutputBudget;
  readonly outputStore?: SessionStore;
  offerDetach(id: string, executionId: string, offer: DetachOffer): () => void;
  reserveTask(): { release(): void; install(task: BackgroundTask, adoption: TaskAdoption): string } | undefined;
}

export interface BackgroundSpawner {
  /** Submit to a durable sandbox and disconnect once its identity is persisted. */
  submitCommand?(environment: Environment, command: string, cwd: string, path: string, parentAddress?: string, toolCallId?: string): Promise<string>;
  spawnCommand(start: CommandStarter, command: string, description: string, options?: ProcessSpawnOptions): string;
  /**
   * Run a command whose stdout lines are events (the Monitor tool). The starter must already
   * redirect stdout to `options.logPath` and stderr to `options.stderrPath`. Optional: a spawner
   * that cannot deliver mid-run notices omits it, and the Monitor tool says so.
   */
  spawnMonitor?(start: CommandStarter, command: string, description: string, options: MonitorSpawnOptions): string;
  /**
   * Run an interactive question as a background task (AskUserQuestion `background: true`).
   * The spawner owns task construction and lifecycle; the tool only supplies the run
   * closure. Optional: a BackgroundSpawner without task management omits it.
   */
  spawnQuestion?(
    run: (signal: AbortSignal) => Promise<ToolResult>,
    description: string,
    options: QuestionSpawnOptions,
  ): { readonly taskId: string; readonly status: string };
  /** Lets a running foreground call become a task (see `ToolRunContext.runTask`). Absent where
   *  no work can outlive its call. */
  readonly localTaskHost?: LocalTaskHost;
  requestDetach?(toolCallId: string, executionId: string): Promise<DetachResult>;
}
