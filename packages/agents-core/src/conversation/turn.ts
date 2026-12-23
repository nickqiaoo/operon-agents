import type { Usage } from "../protocol/index.ts";
import type { TurnStopReason } from "./types.ts";
import { MaxStepsExceededError } from "./errors.ts";
import { addUsage, emptyUsage, subtractUsage } from "../llm/usage.ts";

export interface ExecutionUsage {
  readonly turns: number;
  readonly steps: number;
  /** All model attempts in this execution tree, including permission reviews. */
  readonly modelCalls: number;
  /** Subtotals included in modelCalls and usage, present once a judge has responded. */
  readonly reviewCalls?: number;
  readonly reviewUsage?: Usage;
  readonly toolCalls: number;
  /** Active turn time, excluding waits between pause and resume. */
  readonly elapsedMs: number;
  readonly usage: Usage;
}

type FrameSpend = Pick<ExecutionUsage, "usage" | "reviewUsage" | "reviewCalls"> & { readonly modelCalls?: number };

export interface TurnProgressSnapshot {
  readonly steps: number;
  readonly recoveries: number;
  readonly usage: Usage;
  readonly maxSteps?: number;
}

/** One ledger per execution frame. Child frames have their own limits and usage. */
export class ExecutionBudget {
  readonly maxTurns: number;
  private totals: ExecutionUsage;

  constructor(maxTurns: number, saved?: Partial<ExecutionUsage>) {
    this.maxTurns = maxTurns;
    this.totals = {
      ...(saved?.reviewCalls ? { reviewCalls: saved.reviewCalls, reviewUsage: saved.reviewUsage } : {}),
      turns: saved?.turns ?? 0, steps: saved?.steps ?? 0, modelCalls: saved?.modelCalls ?? 0,
      toolCalls: saved?.toolCalls ?? 0, elapsedMs: saved?.elapsedMs ?? 0, usage: saved?.usage ?? emptyUsage(),
    };
  }

  get usage(): Usage { return this.totals.usage; }
  snapshot(): ExecutionUsage { return { ...this.totals }; }

  get exhausted(): boolean { return this.totals.turns >= this.maxTurns; }

  startTurn(): void {
    if (this.exhausted) throw new Error("Turn budget exhausted.");
    this.count("turns");
  }

  count(key: "turns" | "steps" | "modelCalls" | "toolCalls" | "elapsedMs", delta = 1): void {
    this.totals = { ...this.totals, [key]: this.totals[key] + delta };
  }

  /** Classify a subset of spend already charged to this frame. */
  recordReview(usage: Usage | undefined, calls = 1): void {
    this.totals = {
      ...this.totals,
      modelCalls: this.totals.modelCalls + calls,
      reviewCalls: (this.totals.reviewCalls ?? 0) + calls,
      ...(usage ? { reviewUsage: addUsage(this.totals.reviewUsage ?? emptyUsage(), usage) } : {}),
    };
  }

  /** A resumed child reports cumulative spend. Fold only its new charges. */
  chargeChild(total: FrameSpend, prior?: FrameSpend): Usage {
    const delta = prior ? subtractUsage(total.usage, prior.usage) : total.usage;
    this.charge(delta);
    const calls = (total.reviewCalls ?? 0) - (prior?.reviewCalls ?? 0);
    // modelCalls includes reviews. recordReview accounts for those below, including
    // on older checkpoints which only report review counts.
    const ordinary = (spend: FrameSpend) => (spend.modelCalls ?? spend.reviewCalls ?? 0) - (spend.reviewCalls ?? 0);
    const additional = ordinary(total) - (prior ? ordinary(prior) : 0);
    if (additional > 0) this.count("modelCalls", additional);
    if (calls > 0) {
      const usage = total.reviewUsage;
      this.recordReview(usage && prior?.reviewUsage ? subtractUsage(usage, prior.reviewUsage) : usage, calls);
    }
    return delta;
  }

  charge(usage: Usage): void {
    this.totals = { ...this.totals, usage: addUsage(this.usage, usage) };
  }
}

type Phase = "preparing" | "thinking" | "executing-tools" | "suspended" | "resuming" | "completed" | "aborted" | "failed";

/**
 * How far a turn has got. It outlives a pause, in memory or in a checkpoint, so what the turn runs
 * on (models, callbacks, signals) has no place here.
 */
export class TurnProgress {
  readonly id: string;
  readonly budget: ExecutionBudget;
  private readonly maxSteps?: number;
  private phase: Phase;
  private startedAt = 0;
  private counts: TurnProgressSnapshot;

  constructor(id: string, budget: ExecutionBudget, maxSteps?: number, saved?: TurnProgressSnapshot) {
    this.id = id;
    this.budget = budget;
    this.maxSteps = saved?.maxSteps ?? maxSteps;
    this.counts = saved ?? { steps: 0, recoveries: 0, usage: emptyUsage() };
    this.phase = saved ? "suspended" : "preparing";
  }

  get steps(): number { return this.counts.steps; }
  get recoveries(): number { return this.counts.recoveries; }
  get usage(): Usage { return this.counts.usage; }

  private expect(...allowed: Phase[]): void {
    if (!allowed.includes(this.phase)) throw new Error(`Turn ${this.id} is ${this.phase}, expected ${allowed.join(" or ")}.`);
  }

  begin(resuming: boolean): void {
    this.expect(resuming ? "suspended" : "preparing");
    if (resuming) this.phase = "resuming";
    this.startedAt = performance.now();
  }

  nextStep(): void {
    this.expect("preparing", "thinking", "executing-tools");
    if (this.maxSteps && this.maxSteps > 0 && this.steps >= this.maxSteps) throw new MaxStepsExceededError(this.maxSteps);
    this.phase = "thinking";
    this.counts = { ...this.counts, steps: this.steps + 1 };
    this.budget.count("steps");
  }

  startTools(): void {
    this.expect("thinking", "resuming");
    this.phase = "executing-tools";
  }

  recoverStep(): void {
    this.expect("thinking", "executing-tools");
    this.counts = { ...this.counts, steps: this.steps - 1, recoveries: this.recoveries + 1 };
    this.budget.count("steps", -1);
  }

  recordUsage(usage: Usage): void {
    this.counts = { ...this.counts, usage: addUsage(this.usage, usage) };
    this.budget.charge(usage);
  }

  settle(reason: TurnStopReason): void {
    if (reason === "interrupt") this.expect("executing-tools");
    this.budget.count("elapsedMs", performance.now() - this.startedAt);
    this.phase = reason === "interrupt" ? "suspended" : reason === "aborted" ? "aborted" : reason === "error" ? "failed" : "completed";
  }

  snapshot(): TurnProgressSnapshot {
    this.expect("suspended");
    return { ...this.counts, maxSteps: this.maxSteps };
  }
}
