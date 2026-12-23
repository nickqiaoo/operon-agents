import type { BeforeInputHook, BeforeRunHook, LoopHooks, ShouldContinueAfterStopHook } from "../conversation/types.ts";
import type { Tool } from "../tool/types.ts";
import type {
  AssembledGates,
  Capability,
  RunContributions,
  CapabilityProviderHooks,
  RunContext,
  CapabilityDiagnostic,
  CompactionGate,
  ToolFilter,
  ToolFilterContext,
} from "./capability.ts";
import { InjectionManager } from "./injection.ts";
import type { ToolProvider } from "./tool-provider.ts";

const STOP_TIMEOUT_MS = 5_000;
const START_TIMEOUT_MS = 10_000;
export interface AssembleCapabilitiesOptions {
  /** Max time to wait for a single capability's start(). Default 10s. */
  readonly startTimeoutMs?: number;
  /** Max time to wait for a single capability's stop(). Default 5s. */
  readonly stopTimeoutMs?: number;
}

export class AssembledCapabilities {
  readonly diagnostics: CapabilityDiagnostic[] = [];
  readonly loopHookParts: Array<Partial<LoopHooks>> = [];
  readonly usageAccounting: Array<NonNullable<Capability["accountUsage"]>> = [];
  readonly turnAccounting: Array<NonNullable<Capability["accountTurn"]>> = [];
  readonly boundaryContinuations: ShouldContinueAfterStopHook[] = [];
  readonly runStarts: BeforeRunHook[] = [];
  readonly inputHooks: BeforeInputHook[] = [];
  /**
   * Stable arrays handed to `RunContext.gates`. Capabilities are started and absorbed one
   * at a time, so a consumer that snapshotted at `start()` would miss every gate registered by a
   * capability ordered after it — reading through this live reference avoids depending on order.
   */
  readonly gates: AssembledGates = { compaction: [] as CompactionGate[] };
  readonly injection = new InjectionManager();
  /** Every started capability's provider hooks, in order. */
  readonly providerHooks: CapabilityProviderHooks[] = [];

  private readonly staticTools: Tool[] = [];
  private readonly toolProviders: ToolProvider[] = [];
  private readonly toolFilters: ToolFilter[] = [];
  private readonly started: Capability[] = [];
  private readonly ctx: RunContext;
  private readonly stopTimeoutMs: number;
  constructor(base: Omit<RunContext, "injection" | "gates">, options: AssembleCapabilitiesOptions = {}) {
    this.ctx = { ...base, injection: this.injection, gates: this.gates };
    this.stopTimeoutMs = options.stopTimeoutMs ?? STOP_TIMEOUT_MS;
  }

  /** The run context handed to every capability's `start` and tool provider. */
  get context(): RunContext {
    return this.ctx;
  }

  async listTools(): Promise<Tool[]> {
    const tools = [...this.staticTools];
    for (const provider of this.toolProviders) tools.push(...(await provider.listTools(this.ctx)));
    return tools;
  }

  async whyMissing(name: string): Promise<string | undefined> {
    for (const provider of this.toolProviders) {
      const reason = await provider.whyMissing?.(name);
      if (reason !== undefined) return reason;
    }
    return undefined;
  }

  applyToolFilters(tools: readonly Tool[], ctx: ToolFilterContext): readonly Tool[] {
    let current = tools;
    for (const filter of this.toolFilters) current = filter(current, ctx);
    return current;
  }

  private absorb(capability: RunContributions): void {
    for (const tool of capability.tools ?? []) this.staticTools.push(tool);
    for (const provider of capability.toolProviders ?? []) this.toolProviders.push(provider);
    for (const filter of capability.toolFilters ?? []) this.toolFilters.push(filter);
    if (capability.gates?.compaction) (this.gates.compaction as CompactionGate[]).push(capability.gates.compaction);

    // capability.policies are session-tier contributions — collected once by
    // Session.buildPermissionManager (the manager is session-lived), not per run.

    if (capability.hooks) {
      const hooks = capability.hooks;
      // Run-tier hooks are driven by the Runner itself, not composed into the step environment.
      const { shouldContinueAfterStop, beforeRun, beforeInput, ...loopHooks } = hooks;
      if (Object.keys(loopHooks).length > 0) this.loopHookParts.push(loopHooks);
      if (shouldContinueAfterStop) this.boundaryContinuations.push(shouldContinueAfterStop);
      if (beforeRun) this.runStarts.push(beforeRun);
      if (beforeInput) {
        this.inputHooks.push(beforeInput);
        this.runStarts.push((ctx) => beforeInput({ ...ctx, source: "prompt" }));
      }
    }

    if (capability.provider) {
      this.providerHooks.push(capability.provider);
    }
    this.injection.registerAll(capability.injectors ?? []);
  }

  async stop(): Promise<void> {
    for (const capability of this.started.splice(0).reverse()) {
      if (!capability.stop) continue;
      try {
        // The timeout races AND aborts: the run stops waiting at the deadline, and the
        // straggling stop() is told to release its resources instead of running on
        // unobserved in the background (cancellation is cooperative — see Capability.stop).
        const cancel = new AbortController();
        await withTimeout(Promise.resolve(capability.stop(cancel.signal)), this.stopTimeoutMs, cancel);
      } catch (error) {
        this.diagnostics.push({
          capability: capability.name,
          phase: "stop",
          level: "warn",
          message: `stop failed/timed out: ${messageOf(error)}`,
        });
      }
    }
  }

  async start(capability: Capability, timeoutMs: number): Promise<void> {
    this.started.push(capability);
    if (capability.start) {
      const cancel = new AbortController();
      await withTimeout(Promise.resolve(capability.start(this.ctx, cancel.signal)), timeoutMs, cancel);
    }
    if (capability.accountUsage) this.usageAccounting.push(capability.accountUsage);
    if (capability.accountTurn) this.turnAccounting.push(capability.accountTurn);
    this.absorb(capability);
    for (const group of capability.contributions ?? []) this.absorb(group);
  }
}

export async function assembleCapabilities(
  capabilities: readonly Capability[],
  ctx: Omit<RunContext, "injection" | "gates">,
  options: AssembleCapabilitiesOptions = {},
): Promise<AssembledCapabilities> {
  const assembled = new AssembledCapabilities(ctx, options);
  const startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS;
  const seenNames = new Set<string>();
  try {
    for (const capability of capabilities) {
      if (seenNames.has(capability.name)) throw new Error("duplicate capability name: " + capability.name);
      seenNames.add(capability.name);
      await assembled.start(capability, startTimeoutMs);
    }
  } catch (error) {
    await assembled.stop();
    throw error;
  }
  return assembled;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function withTimeout<T>(promise: Promise<T>, ms: number, cancel?: AbortController): Promise<T> {
  // `Infinity` means "no deadline" — handed to setTimeout it would overflow and fire at once.
  if (!Number.isFinite(ms)) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new Error(`timed out after ${ms}ms`);
      cancel?.abort(error);
      reject(error);
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
