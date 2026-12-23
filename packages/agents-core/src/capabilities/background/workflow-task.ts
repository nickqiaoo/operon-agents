import { settleRun } from "./settle-run.ts";
import type { BackgroundTask, WorkflowBackgroundTaskInfo, BackgroundTaskInfoBase, BackgroundTaskSink, TaskOutputLocation } from "../../tool/background-task.ts";

/** What a background workflow's run resolves with. */
export interface WorkflowRunOutcome {
  readonly runStatus: "completed" | "failed";
  readonly outputIncomplete?: boolean;
  /** The report for the model; see {@link WorkflowBackgroundTaskInfo.result}. */
  readonly result?: string;
}

export interface WorkflowBackgroundTaskOptions {
  readonly timeoutMs?: number;
  readonly abort?: () => void;
  readonly workflowName?: string;
  readonly runId?: string;
  readonly parentAddress?: string;
  readonly toolCallId?: string;
  /** The run's journal address (`workflow:<runId>`) — every background workflow must have one. */
  readonly address: string;
}

/**
 * A background task that runs a Workflow to completion.
 *
 * Holds no output. Every step the run takes — inputs, each agent starting and returning, the
 * script's `log()` lines, failures, the outcome — is appended to its journal as it happens, so
 * the task names that address and nothing else. The progress this used to mirror into the sink
 * was a strictly worse copy: bounded by a buffer, gone with the process, and — because it was
 * only wired up on the detach path — a different thing depending on whether the run had been
 * backgrounded from the start.
 */
export class WorkflowBackgroundTask implements BackgroundTask {
  readonly kind = "workflow" as const;
  readonly idPrefix: string = "workflow";
  readonly description: string;
  readonly timeoutMs?: number;
  readonly workflowName?: string;
  readonly runId?: string;
  readonly parentAddress?: string;
  readonly toolCallId?: string;
  readonly outputLocation?: TaskOutputLocation;
  private runStatus?: string;
  private result?: string;
  private outputIncomplete?: boolean;
  private run?: (sink: BackgroundTaskSink) => Promise<WorkflowRunOutcome>;
  private abort?: () => void;

  constructor(
    run: (sink: BackgroundTaskSink) => Promise<WorkflowRunOutcome>,
    description: string,
    options: WorkflowBackgroundTaskOptions,
  ) {
    if (typeof options.address !== "string" || options.address.length === 0) {
      throw new Error("A background Workflow requires its durable journal address.");
    }
    this.run = run;
    this.description = description;
    this.timeoutMs = options.timeoutMs;
    this.abort = options.abort;
    this.workflowName = options.workflowName;
    this.runId = options.runId;
    this.parentAddress = options.parentAddress;
    this.toolCallId = options.toolCallId;
    this.outputLocation = { kind: "workflow-run", address: options.address };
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
        this.runStatus = outcome.runStatus;
        this.outputIncomplete = outcome.outputIncomplete;
        this.result = outcome.result || undefined;
        return { status: outcome.runStatus };
      },
    });
  }

  toInfo(base: BackgroundTaskInfoBase): WorkflowBackgroundTaskInfo {
    return {
      ...base,
      kind: "workflow",
      workflowName: this.workflowName,
      runId: this.runId,
      runStatus: this.runStatus,
      ...(this.outputIncomplete && { outputIncomplete: true }),
      ...(this.result !== undefined ? { result: this.result } : {}),
    };
  }
}
