import { errorMessage, isAbortError } from "../../conversation/errors.ts";
import type { BackgroundTaskSettlement, BackgroundTaskSink } from "../../tool/background-task.ts";

/** A run that produces one outcome — an agent, a workflow, a program — driven to its settlement. */
export interface SettledRun<T> {
  readonly run: (sink: BackgroundTaskSink) => Promise<T>;
  /** Stops the run. Called when the task is stopped, and when its deadline passes. */
  readonly abort?: () => void;
  readonly timeoutMs?: number;
  /** Record the outcome on the task and say how it ended. */
  readonly settled: (outcome: T) => BackgroundTaskSettlement;
}

const EXPIRED: unique symbol = Symbol("background-task-deadline");

export async function settleRun<T>(sink: BackgroundTaskSink, options: SettledRun<T>): Promise<void> {
  const { run, abort, timeoutMs, settled } = options;
  const stop = (): void => abort?.();
  if (sink.signal.aborted) stop();
  else sink.signal.addEventListener("abort", stop, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      run(sink),
      ...(timeoutMs !== undefined && timeoutMs > 0
        ? [new Promise<typeof EXPIRED>((resolve) => { timer = setTimeout(() => resolve(EXPIRED), timeoutMs); })]
        : []),
    ]);
    if (outcome === EXPIRED) {
      stop();
      await sink.settle({ status: "timed_out" });
      return;
    }
    await sink.settle(settled(outcome as T));
  } catch (error: unknown) {
    await sink.settle(sink.signal.aborted && isAbortError(error)
      ? { status: "killed" }
      : { status: "failed", stopReason: errorMessage(error) });
  } finally {
    clearTimeout(timer);
    sink.signal.removeEventListener("abort", stop);
  }
}
