import { settleRun } from "./settle-run.ts";
import type { AgentBackgroundTaskInfo, BackgroundTask, BackgroundTaskInfoBase, BackgroundTaskSink, TaskOutputLocation } from "../../tool/background-task.ts";

/** What a background agent's run resolves with. */
export interface AgentRunOutcome {
  readonly agentStatus: string;
  /** Its final answer, if it gave one. */
  readonly result?: string;
}

export interface AgentBackgroundTaskOptions {
  readonly timeoutMs?: number;
  readonly abort?: () => void;
  readonly agentId?: string;
  readonly subagentType?: string;
  readonly parentAddress?: string;
  readonly toolCallId?: string;
  /** The sub-agent's own conversation shard — every background agent must have one. */
  readonly address: string;
}

/**
 * A sub-agent run as a background task.
 *
 * Holds NO output. The sub-agent's answer is the last assistant message of its shard, written
 * there by its own conversation as the run proceeds — so this task states the address and
 * stops, exactly as {@link CommandBackgroundTask} states a log path. Copying the answer into
 * the sink as well would make a third copy (after the shard and the projection that folds the
 * same events), authoritative in none of them, and — because the copy is only written when the
 * run settles — would leave a reader of a RUNNING agent staring at an empty buffer while the
 * shard already holds every message so far.
 */
export class AgentBackgroundTask implements BackgroundTask {
  readonly kind = "agent" as const;
  readonly idPrefix: string = "agent";
  readonly description: string;
  readonly timeoutMs?: number;
  readonly agentId?: string;
  readonly subagentType?: string;
  readonly parentAddress?: string;
  readonly toolCallId?: string;
  readonly outputLocation?: TaskOutputLocation;
  private agentStatus?: string;
  private result?: string;
  private run?: () => Promise<AgentRunOutcome>;
  private abort?: () => void;

  constructor(
    run: Promise<AgentRunOutcome> | (() => Promise<AgentRunOutcome>),
    description: string,
    options: AgentBackgroundTaskOptions,
  ) {
    if (typeof options.address !== "string" || options.address.length === 0) {
      throw new Error("A background Agent requires its durable conversation address.");
    }
    this.run = typeof run === "function" ? run : () => run;
    this.description = description;
    this.timeoutMs = options.timeoutMs;
    this.abort = options.abort;
    this.agentId = options.agentId;
    this.subagentType = options.subagentType;
    this.parentAddress = options.parentAddress;
    this.toolCallId = options.toolCallId;
    this.outputLocation = { kind: "conversation", address: options.address };
  }

  async start(sink: BackgroundTaskSink): Promise<void> {
    // Terminal task records must not retain a finished tool's execution context.
    const { run, abort } = this;
    if (!run) throw new Error("Task already started");
    this.run = undefined;
    this.abort = undefined;
    await settleRun(sink, {
      run,
      abort,
      timeoutMs: this.timeoutMs,
      settled: (outcome) => {
        this.agentStatus = outcome.agentStatus;
        this.result = outcome.result || undefined;
        return { status: taskStatusFromAgent(outcome.agentStatus) };
      },
    });
  }

  toInfo(base: BackgroundTaskInfoBase): AgentBackgroundTaskInfo {
    return {
      ...base,
      kind: "agent",
      agentId: this.agentId,
      subagentType: this.subagentType,
      agentStatus: this.agentStatus,
      ...(this.result !== undefined ? { result: this.result } : {}),
    };
  }
}

function taskStatusFromAgent(status: string): "completed" | "failed" | "paused" | "killed" {
  if (status === "completed") return "completed";
  if (status === "paused") return "paused";
  if (status === "cancelled") return "killed";
  return "failed";
}
