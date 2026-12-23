import { randomUUID } from "node:crypto";
import type { BackgroundSpawner, DetachResult, LocalTaskHost } from "../background.ts";
import type { Environment } from "../environment.ts";
import type { ToolTaskOptions, ToolTaskResponse, ToolUpdate } from "../types.ts";
import { ExecutionOutput } from "./tool-output.ts";

const unavailable = { moved: false, reason: "unavailable" } as const;
const PREPARE_TIMEOUT_MS = 15_000;
const ABORT_GRACE_MS = 2_000;
const FOREGROUND_FLUSH_MS = 250;

interface ExecutionOptions {
  parent: AbortSignal;
  id: string;
  environment: Environment;
  background?: BackgroundSpawner;
  nested?: boolean;
  advertise(executionId: string): void;
  update(event: ToolUpdate): void;
}

/** One execution per admitted plan.run. A detached task shares its signal and its writer.
 * `runTask` is the only way a running call becomes a task: a command, an MCP request, a program
 * and an agent all transfer through it. */
export class ToolExecution {
  private readonly controller = new AbortController();
  readonly signal: AbortSignal = this.controller.signal;
  readonly output: ExecutionOutput;
  private readonly options: ExecutionOptions;
  private readonly host?: LocalTaskHost;
  private readonly parentStopped = (): void => this.controller.abort(this.options.parent.reason);
  private phase: "foreground" | "background" | "closed" = "foreground";
  private retract?: () => void;
  private started = false;
  private activeInputs = 0;
  private endPreparation?: () => void;

  constructor(options: ExecutionOptions) {
    this.options = options;
    this.host = options.background?.localTaskHost;
    this.output = new ExecutionOutput(event => {
      if (this.attached) options.update(event);
    });
    if (options.parent.aborted) this.parentStopped();
    else options.parent.addEventListener("abort", this.parentStopped, { once: true });
  }

  get attached(): boolean { return this.phase === "foreground" && !this.signal.aborted; }

  /** The attempt owns cancellation, its grace period and cleanup. A detached
   * producer retains its signal and writer after the foreground receipt. */
  async run<T>(name: string, invoke: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let arm!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      arm = () => {
        timer = setTimeout(() => reject(new Error(`Tool "${name}" aborted by grace timeout (${ABORT_GRACE_MS}ms)`)), ABORT_GRACE_MS);
      };
    });
    try {
      if (!this.attached) throw new Error("Tool execution cancelled.");
      this.signal.addEventListener("abort", arm, { once: true });
      return await Promise.race([invoke(), aborted]);
    } finally {
      clearTimeout(timer);
      this.signal.removeEventListener("abort", arm);
      this.close();
    }
  }

  /** Keep a live nested approval attached until it has been answered. */
  async withInput<T>(ask: () => Promise<T>): Promise<T> {
    if (!this.attached) throw new Error("Only an attached call can request input.");
    this.activeInputs++;
    this.endPreparation?.();
    try { return await ask(); }
    finally { this.activeInputs--; }
  }

  private releaseForeground(): void {
    this.retract?.();
    this.retract = undefined;
    this.options.parent.removeEventListener("abort", this.parentStopped);
  }

  close(): void {
    this.releaseForeground();
    if (this.phase === "foreground") {
      this.phase = "closed";
      // A slow remote writer cannot hold the foreground result hostage.
      void this.output.close();
    }
  }

  private transfer(): void {
    this.phase = "background";
    this.releaseForeground();
    this.output.detach();
  }

  runTask = async <T>(spec: ToolTaskOptions<T>): Promise<ToolTaskResponse<T>> => {
    if (!this.attached || this.started) throw new Error("Execution is no longer available");
    this.started = true;
    const attached = () => this.attached;
    const output = this.output;
    const { deadline } = spec;
    const candidate = spec.detachable === false || (this.options.nested && !spec.background) ? undefined : this.host;
    const store = candidate?.outputStore;
    const host = spec.output.kind === "records" && !store ? undefined : candidate;
    if (spec.background && !host) throw new Error("Background execution is unavailable.");
    if (host && store && spec.output.kind === "records") output.enableRecords(store, host.outputBudget, spec.output.thresholdBytes);

    let finished = false;
    let timedOut = false;
    let retained: { outputAddress?: string; outputIncomplete?: true } = {};
    let pending: Promise<T> | undefined;
    let preparing: Promise<DetachResult> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let offerTimer: ReturnType<typeof setTimeout> | undefined;
    const clearTimers = (): void => {
      clearTimeout(deadlineTimer);
      clearTimeout(offerTimer);
    };
    // Its own signal, not the call's: work stopped by its deadline is still waited for, while an
    // aborted call is abandoned after a short grace period.
    const work = new AbortController();
    const abortWork = (): void => {
      clearTimers();
      work.abort(this.signal.reason);
    };
    this.signal.addEventListener("abort", abortWork, { once: true });
    const stop = (): void => this.controller.abort();
    const wait = (): Promise<T> => pending ??= (async () => {
      let final: { type: "result" | "error"; text: string } | undefined;
      try {
        if (this.signal.aborted) throw new DOMException("Stopped before launch", "AbortError");
        const value = await spec.run(attached, work.signal);
        finished = true;
        if (output.address && spec.output.kind === "records") {
          try { final = spec.output.final?.(value); }
          catch { output.status.incomplete = true; }
        }
        return value;
      } catch (error) {
        final = { type: "error", text: error instanceof Error ? error.message : String(error) };
        throw error;
      } finally {
        finished = true;
        this.signal.removeEventListener("abort", abortWork);
        this.endPreparation?.();
        this.retract?.();
        if (this.phase === "background") {
          await output.close(final);
        } else if (output.address || output.status.incomplete) {
          // Only publish a readable, finalized address. A slow store cannot
          // hold a foreground result beyond one flush interval.
          const closing = output.close(final);
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const flushed = !preparing && !this.signal.aborted && !output.status.incomplete &&
              await Promise.race([
                closing.then(() => true),
                new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), FOREGROUND_FLUSH_MS); }),
              ]);
            retained = flushed && !output.status.incomplete && output.address
              ? { outputAddress: output.address }
              : { outputIncomplete: true };
          } finally {
            clearTimeout(timer);
          }
        }
      }
    })();

    let reply!: (response: ToolTaskResponse<T>) => void;
    const receipt = new Promise<ToolTaskResponse<T>>(resolve => { reply = resolve; });
    const refusal = (): DetachResult | undefined => {
      if (finished || !this.attached || work.signal.aborted) return unavailable;
      const allowed = this.activeInputs ? "input" : spec.canDetach?.() ?? true;
      return allowed === "input" ? { moved: false, reason: "input" } : allowed ? undefined : unavailable;
    };
    const adopt = async (reason: "background" | "requested" | "timeout"): Promise<DetachResult> => {
      const refused = host ? refusal() : unavailable;
      if (!host || refused) return refused ?? unavailable;
      const reservation = host.reserveTask();
      if (!reservation) return { moved: false, reason: "capacity" };
      let timer: ReturnType<typeof setTimeout> | undefined;
      let outputAddress: string | undefined;
      try {
        if (spec.output.kind === "records") {
          const interrupted = new Promise<undefined>(resolve => {
            this.endPreparation = () => resolve(undefined);
            this.signal.addEventListener("abort", this.endPreparation, { once: true });
            timer = setTimeout(this.endPreparation, PREPARE_TIMEOUT_MS);
          });
          outputAddress = await Promise.race([output.prepare(), interrupted]).catch(() => undefined);
          const late = refusal();
          if (late) return late;
          if (!outputAddress || output.status.incomplete || host.outputStore !== store) return { moved: false, reason: "output" };
        }
        const task = spec.adapter({ wait, stop, outputAddress });
        const late = refusal();
        if (late) return late;
        const taskId = reservation.install(task, {
          owner: this.controller,
          outputStatus: output.status,
          commit: id => {
            clearTimers();
            this.transfer();
            reply({ kind: "detached", taskId: id, reason });
          },
        });
        return { moved: true, taskId };
      } finally {
        clearTimeout(timer);
        if (this.endPreparation) this.signal.removeEventListener("abort", this.endPreparation);
        this.endPreparation = undefined;
        reservation.release();
      }
    };
    if (spec.background) {
      // The manager starts wait() only after admitting the job and recording its origin.
      const result = await adopt("background");
      if (!result.moved) {
        this.signal.removeEventListener("abort", abortWork);
        if (result.reason === "capacity") throw new Error("Too many background tasks are already running.");
        if (result.reason === "output") throw new Error("Could not prepare background output.");
        throw new Error("Background execution is unavailable.");
      }
      return receipt;
    }

    const move = (reason: "requested" | "timeout"): Promise<DetachResult> => preparing ??= adopt(reason)
      .catch((): DetachResult => ({ moved: false, reason: "failed" }))
      .finally(() => { preparing = undefined; });
    const offer = (): void => {
      if (!host || finished || !this.attached) return;
      const executionId = randomUUID();
      this.retract = host.offerDetach(this.options.id, executionId, { request: () => move("requested") });
      this.options.advertise(executionId);
    };
    const expire = async (): Promise<void> => {
      if (deadline!.then !== "stop" && (await move("timeout")).moved) return;
      if (deadline!.then === "detach" || finished || !this.attached) return;
      timedOut = true;
      work.abort(new DOMException("The deadline passed", "TimeoutError"));
    };
    if (deadline) deadlineTimer = setTimeout(() => void expire(), deadline.ms);
    if (spec.offerAfterMs) {
      offerTimer = setTimeout(offer, spec.offerAfterMs);
      offerTimer.unref?.();
    } else offer();
    try {
      const response = await Promise.race([
        wait().then(value => ({ kind: "completed" as const, value, ...(timedOut && { timedOut: true as const }), ...retained })),
        receipt,
      ]);
      if (response.kind === "detached") {
        this.options.update({ kind: "custom", customKind: "detached", customData: { taskId: response.taskId } });
      }
      return response;
    } finally {
      clearTimers();
      this.retract?.();
      this.retract = undefined;
    }
  };
}
