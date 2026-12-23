import { errorMessage } from "../conversation/errors.ts";
import type { CommandStarter, ProcessSpawnOptions } from "./background.ts";
import type { BackgroundTask, BackgroundTaskInfoBase, BackgroundTaskSink, CommandBackgroundTaskInfo, TaskOutputLocation } from "./background-task.ts";
import type { CommandHandle } from "./environment.ts";

/** Why a command task that was asked to stop settled as failed rather than killed. */
export const COMMAND_NOT_STOPPED_REASON =
  "a stop was requested, but the command could not be confirmed stopped and may still be running";

/** How a command ended. "killed" means it was asked to stop, whatever its exit code says. */
export interface CommandOutcome {
  readonly status: "completed" | "failed" | "killed";
  readonly exitCode: number | null;
  /** It was asked to stop and the backend could not confirm it did. */
  readonly stillRunning?: true;
  /** The live preview missed output; the log file has all of it. */
  readonly outputIncomplete?: true;
}

/**
 * One command, which may start in the foreground and end as a background task. {@link run}
 * launches it; as a task it is launched by the manager, or joined if it is already running.
 * The environment owns log capture and process termination, so moving it changes who waits for
 * it and nothing about where its output goes.
 */
export class CommandBackgroundTask implements BackgroundTask {
  readonly kind = "process" as const;
  readonly idPrefix = "bash";
  readonly command: string;
  readonly description: string;
  /**
   * Where this command's output actually lives. A FACT, not a behaviour: the task states the
   * location and nothing else, and whoever wants to look owns every decision about how much
   * to read. BackgroundManager rejects process tasks without this file.
   */
  readonly outputLocation?: TaskOutputLocation;
  readonly parentAddress?: string;
  readonly toolCallId?: string;
  private readonly launch: CommandStarter;
  private running?: Promise<CommandOutcome>;
  private handle?: CommandHandle;
  private outcome?: CommandOutcome;
  private sink?: BackgroundTaskSink;

  constructor(start: CommandStarter, command: string, description: string, options: ProcessSpawnOptions = {}) {
    this.launch = start;
    this.command = command;
    this.description = description;
    this.parentAddress = options.parentAddress;
    this.toolCallId = options.toolCallId;
    const { logPath, environment } = options;
    if (logPath !== undefined && environment !== undefined) this.outputLocation = { kind: "file", environment, path: logPath };
  }

  /** Launch the command. `onOutput` is a foreground observer; it is dropped when the command
   *  becomes a task, because nobody is looking and a read can be a whole remote command. */
  run(signal: AbortSignal, onOutput?: (chunk: string) => void): Promise<CommandOutcome> {
    if (this.running) throw new Error("Command already started");
    return this.running = this.execute(signal, onOutput);
  }

  private async execute(signal: AbortSignal, onOutput?: (chunk: string) => void): Promise<CommandOutcome> {
    let result;
    try {
      // `run` resolves only after both streams are fully drained, so there is no trailing
      // output to race a drain timer against.
      result = await this.launch({
        signal,
        onStart: async (handle) => {
          this.handle = handle;
          if (this.sink) await this.adoptHandle(this.sink);
        },
        onOutput: onOutput && ((chunk) => { if (!this.sink) onOutput(chunk); }),
      });
    } catch (error) {
      if (!signal.aborted) throw error;
      return this.outcome = { status: "killed", exitCode: null };
    }
    return this.outcome = {
      status: signal.aborted ? "killed" : result.exitCode === 0 ? "completed" : "failed",
      exitCode: result.exitCode ?? null,
      ...(signal.aborted && !result.terminated && { stillRunning: true }),
      ...(result.outputIncomplete && { outputIncomplete: true }),
    };
  }

  /** Record who the process is, so a restart can find it, and stop following its output. */
  private async adoptHandle(sink: BackgroundTaskSink): Promise<void> {
    void this.handle?.stopOutput?.();
    await sink.update?.();
  }

  async start(sink: BackgroundTaskSink): Promise<void> {
    this.sink = sink;
    try {
      if (this.running && this.handle) await this.adoptHandle(sink);
      const outcome = await (this.running ?? this.run(sink.signal));
      // The backend walked away rather than stopped it. "killed" would tell the model and the
      // user the command is gone when it may well still be running.
      await sink.settle(outcome.stillRunning
        ? { status: "failed", stopReason: COMMAND_NOT_STOPPED_REASON }
        : { status: outcome.status });
    } catch (error: unknown) {
      await sink.settle({ status: "failed", stopReason: errorMessage(error) });
    }
  }

  toInfo(base: BackgroundTaskInfoBase): CommandBackgroundTaskInfo {
    const location = this.outputLocation;
    return {
      ...base,
      kind: "process",
      command: this.command,
      process: this.handle && location?.kind === "file"
        ? { pid: this.handle.pid, sandboxId: location.environment.sandbox.id } : undefined,
      exitCode: this.outcome?.exitCode ?? null,
    };
  }
}
