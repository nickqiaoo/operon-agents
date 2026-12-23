/**
 * The contract between work that outlives a tool call and whoever keeps track of it. It sits beside
 * the tool types because both sides of a hand-over need it: the loop that owns the running call and
 * the background capability that adopts it.
 */
import { outputEnvironmentId } from "./task-log.ts";
import type { Environment } from "./environment.ts";

export type BackgroundTaskStatus = "running" | "completed" | "failed" | "paused" | "timed_out" | "killed" | "lost";

export const TERMINAL_STATUSES: ReadonlySet<BackgroundTaskStatus> = new Set<BackgroundTaskStatus>([
  "completed",
  "failed",
  "paused",
  "timed_out",
  "killed",
  "lost",
]);

export type BackgroundTaskSettlementStatus = "completed" | "failed" | "paused" | "timed_out" | "killed";

export interface BackgroundTaskSettlement {
  readonly status: BackgroundTaskSettlementStatus;
  readonly stopReason?: string;
}

export interface BackgroundTaskInfoBase {
  readonly taskId: string;
  /** Conversation line + assistant tool call that created this task. Together they are unique
   *  inside a session and let crash recovery find the task even when its spawn acknowledgement
   *  never made it into the parent conversation. */
  readonly parentAddress?: string;
  readonly toolCallId?: string;
  readonly description: string;
  readonly status: BackgroundTaskStatus;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly stopReason?: string;
  readonly terminalNotificationSuppressed?: boolean;
  readonly timeoutMs?: number;
  /** Stable pointer to the task's complete output. This is the wire/store shape: unlike
   *  {@link TaskOutputLocation}, it contains no live Environment handle and survives restart. */
  readonly outputRef?: TaskOutputRef;
  /** Output retention failure, independent of the tool's own terminal status. */
  readonly outputIncomplete?: boolean;
}

export interface McpTaskInfo extends BackgroundTaskInfoBase {
  readonly kind: "mcp";
  readonly sessionId: string;
  readonly serverName: string;
  readonly serverFingerprint: string;
  readonly ownerKey?: string;
  readonly toolName: string;
  readonly remoteTaskId?: string;
  readonly remoteStatus?: string;
  readonly pollIntervalMs?: number;
  readonly expiresAt?: number;
  readonly parked?: boolean;
  readonly result?: string;
  readonly subscription?: {
    readonly name: string;
    readonly arguments: Record<string, unknown>;
    readonly cursor: string | null;
    readonly recentIds: readonly string[];
  };
}

/** What a Monitor adds to its command's record. */
export interface MonitorTaskInfo {
  /** Notices that reached the conversation (event batches, not lines). */
  readonly eventsDelivered: number;
  /** Batches dropped by the rate limit. */
  readonly eventsSuppressed: number;
  /** Where the command's stderr went. stderr never becomes an event. */
  readonly stderrPath: string;
  /** The deadline the watch was armed with. */
  readonly timeoutMs: number;
  /** Why the watch ended, when the monitor ended it rather than the command. */
  readonly endedBy?: "expired" | "too_much_output";
}

export interface CommandBackgroundTaskInfo extends BackgroundTaskInfoBase {
  /** Wire value kept as "process" — persisted task records use it. */
  readonly kind: "process";
  readonly process?: { readonly pid: number; readonly sandboxId: string };
  readonly command: string;
  readonly exitCode: number | null;
  /** Present on a Monitor's task: its stdout is an event stream, not a result. */
  readonly monitor?: MonitorTaskInfo;
}

export interface AgentBackgroundTaskInfo extends BackgroundTaskInfoBase {
  readonly kind: "agent";
  readonly agentId?: string;
  readonly subagentType?: string;
  /** The subagent run's own terminal status (finer than the task status), once settled. */
  readonly agentStatus?: string;
  /** The sub-agent's final answer, carried into the settle notice so the model gets it there,
   *  as Claude Code's `<result>` does — there is no tool to fetch it afterwards. */
  readonly result?: string;
}

export interface QuestionBackgroundTaskInfo extends BackgroundTaskInfoBase {
  readonly kind: "question";
  readonly questionCount: number;
  /**
   * What the user answered, once they have. Held on the task rather than pushed through the
   * sink because it is not output in the streaming sense — it arrives whole, exactly once, and
   * its one consumer is the settle notification that carries it into the conversation. (It has
   * to be carried: an answer is the user speaking, reproducible from nowhere.)
   */
  readonly answer?: string;
}

export interface WorkflowBackgroundTaskInfo extends BackgroundTaskInfoBase {
  readonly kind: "workflow";
  readonly workflowName?: string;
  readonly runId?: string;
  /** The workflow run's own terminal status (finer than the task status), once settled. */
  readonly runStatus?: string;
  /** Completion notice preview. The journal holds the full result. */
  readonly result?: string;
}

export interface CodeBackgroundTaskInfo extends BackgroundTaskInfoBase {
  readonly kind: "code";
  /** The model's one-line description of the program. */
  readonly program: string;
  /** Small terminal preview for the completion notice. Full text stays in the output shard. */
  readonly result?: string;
}

export type BackgroundTaskInfo =
  | McpTaskInfo
  | CommandBackgroundTaskInfo
  | AgentBackgroundTaskInfo
  | QuestionBackgroundTaskInfo
  | WorkflowBackgroundTaskInfo
  | CodeBackgroundTaskInfo;

export interface BackgroundTaskSink {
  readonly signal: AbortSignal;
  update?(): Promise<void>;
  settle(settlement: BackgroundTaskSettlement): Promise<boolean>;
  /**
   * Tell the model something while the task is still running (a Monitor's event). Delivered at
   * the next step boundary. Not a settle: the task keeps running, and the settle-notification
   * ledger is untouched. Absent where nothing can deliver it.
   */
  notify?(text: string, options: { readonly housekeeping: boolean }): void;
}

/**
 * Where a task's output already lives — a FACT the task states, never a copy it holds.
 *
 * The variants exist because output has several native homes and none is this process. A
 * command's bytes are written by the OS into a file on the environment; a sub-agent's messages are
 * appended by its conversation into a shard of the session store. In both cases the substance
 * is already somewhere durable, addressable, and (for the shard) shared with every other view
 * of the same data — the projection a UI subscribes to reads that identical record.
 *
 * Declaring the location instead of mirroring the content is what keeps a task from paying for
 * observation nobody asked for, from capping history at whatever a buffer holds, and from
 * creating a second copy whose authority is ambiguous. Production background work must
 * declare one of these locations. The sole exception is a question: its answer is
 * unreproducible user input and therefore rides along with its settle notification instead
 * of pretending to be a separately retrievable result.
 */
export type TaskOutputRef =
  | { readonly kind: "store"; readonly address: string }
  | { readonly kind: "file"; readonly path: string; readonly environmentId?: string }
  | { readonly kind: "conversation"; readonly address: string }
  | { readonly kind: "workflow-run"; readonly address: string }
  | { readonly kind: "code-run"; readonly address: string };

export type TaskOutputLocation =
  | { readonly kind: "store"; readonly address: string }
  /** Redirected on the environment: `<home>/.operon/tasks/<id>.log` and the like. */
  | { readonly kind: "file"; readonly environment: Environment; readonly path: string }
  /** A sub-agent's own conversation shard, read back and reduced to its latest answer. */
  | { readonly kind: "conversation"; readonly address: string }
  /** A workflow run's journal: inputs, every agent result, and the outcome. */
  | { readonly kind: "workflow-run"; readonly address: string }
  | { readonly kind: "code-run"; readonly address: string };

/** Strip runtime-only handles at the persistence/event boundary. */
export function taskOutputRef(location: TaskOutputLocation | undefined): TaskOutputRef | undefined {
  if (location === undefined) return undefined;
  if (location.kind !== "file") return { kind: location.kind, address: location.address };
  const environmentId = outputEnvironmentId(location.environment);
  return { kind: "file", path: location.path, ...(environmentId ? { environmentId } : {}) };
}

export interface BackgroundTaskOutputSnapshot {
  /** The bounded output window returned by this read. */
  readonly content: string;
  /** Total UTF-8 bytes in the authoritative output. */
  readonly sizeBytes: number;
  /** UTF-8 bytes present in `content` after boundary alignment. */
  readonly contentBytes: number;
  readonly truncated: boolean;
  /** Continue after this snapshot without re-reading its prefix. */
  readonly nextCursor?: string;
}

export interface BackgroundTaskOutputDelta {
  readonly content: string;
  /** Opaque cursor to pass to the next delta read. */
  readonly nextCursor: string;
  /** Replace a mutable preview instead of appending this chunk to it. */
  readonly replace?: boolean;
  readonly hasMore?: boolean;
  /** False for snapshot-only tasks. */
  readonly followable: boolean;
}

export interface TaskOutputSource {
  snapshot(maxBytes?: number): Promise<BackgroundTaskOutputSnapshot>;
  read(cursor?: string, maxBytes?: number): Promise<BackgroundTaskOutputDelta>;
  /** Follow on demand. Stop only this observer, never the producer. */
  follow?(cursor: string | undefined, listener: (page: BackgroundTaskOutputDelta) => void): { stop(): Promise<void> };
}

export interface BackgroundTask {
  readonly idPrefix: string;
  onRegistered?(taskId: string): void;
  /** True only at a safe point where restoring this task can resume its work. */
  canReleaseSession?(): boolean;
  /** End an idle wait early when the host knows external state may have changed. */
  requestRefresh?(): void;
  /** A state check is in progress. Independent of whether the task keeps the session open. */
  readonly refreshing?: boolean;
  readonly kind: BackgroundTaskInfo["kind"];
  readonly description: string;
  readonly parentAddress?: string;
  readonly toolCallId?: string;
  readonly timeoutMs?: number;

  /** Aborting `sink.signal` is the whole stop protocol — there is no second, harder step.
   *  A task that drives a command forwards the signal to `environment.run`, where SIGTERM →
   *  grace → SIGKILL escalation lives. */
  start(sink: BackgroundTaskSink): void | Promise<void>;
  toInfo(base: BackgroundTaskInfoBase): BackgroundTaskInfo;
  /** Where this task's output already lives. Required by the manager for every kind except a
   *  question. Readers window it on demand; see {@link TaskOutputLocation}. */
  readonly outputLocation?: TaskOutputLocation;
  /** Live dependencies can outlast the foreground even when output lives in SessionStore. */
  readonly executionEnvironment?: Environment;
}

export function isBackgroundTaskTerminal(status: BackgroundTaskStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}
