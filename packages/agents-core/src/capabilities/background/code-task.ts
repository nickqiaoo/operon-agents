import { CODE_ADDRESS } from "../../tool/execution/code-output.ts";
import { settleRun } from "./settle-run.ts";
import type { Environment } from "../../tool/environment.ts";
import type { BackgroundTask, CodeBackgroundTaskInfo, BackgroundTaskInfoBase, BackgroundTaskSink, TaskOutputLocation } from "../../tool/background-task.ts";

export interface CodeBackgroundTaskOptions {
  readonly timeoutMs?: number;
  readonly abort?: () => void;
  readonly parentAddress?: string;
  readonly toolCallId?: string;
  readonly outputAddress: string;
  readonly environment: Environment;
}

interface CodeOutcome { ok: boolean; stopReason?: string; result?: string }

/** The running program can still dispatch tools on its environment. Its record shard
 * remains readable through SessionStore even after that environment has disappeared. */
export class CodeBackgroundTask implements BackgroundTask {
  readonly kind = "code" as const;
  readonly idPrefix: string = "code";
  readonly description: string;
  readonly timeoutMs?: number;
  readonly parentAddress?: string;
  readonly toolCallId?: string;
  readonly outputLocation: TaskOutputLocation;
  readonly executionEnvironment: Environment;
  private result?: string;
  private run?: (sink: BackgroundTaskSink) => Promise<CodeOutcome>;
  private abort?: () => void;

  constructor(
    run: (sink: BackgroundTaskSink) => Promise<CodeOutcome>,
    description: string,
    options: CodeBackgroundTaskOptions,
  ) {
    if (!CODE_ADDRESS.test(options.outputAddress)) throw new Error("Invalid program output address");
    this.run = run;
    this.description = description;
    this.timeoutMs = options.timeoutMs;
    this.abort = options.abort;
    this.parentAddress = options.parentAddress;
    this.toolCallId = options.toolCallId;
    this.executionEnvironment = options.environment;
    this.outputLocation = { kind: "code-run", address: options.outputAddress };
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
        if (outcome.result) {
          const chars = Array.from(outcome.result);
          this.result = chars.length > 1000 ? chars.slice(0, 1000).join("") + "…" : outcome.result;
        }
        return outcome.ok ? { status: "completed" } : { status: "failed", stopReason: outcome.stopReason };
      },
    });
  }

  toInfo(base: BackgroundTaskInfoBase): CodeBackgroundTaskInfo {
    return { ...base, kind: "code", program: this.description, ...(this.result ? { result: this.result } : {}) };
  }
}
