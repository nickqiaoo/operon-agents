import { z } from "zod";
import type { AssistantMessage, JsonObject, JsonValue, ToolCall, ToolResultMessage } from "../protocol/index.ts";
import { ToolAccesses } from "../tool/access.ts";
import type { NestedCallResult, NestedToolDispatcher, Tool, ToolInputRequest, ToolPlan, ToolResult, ToolResumeContext } from "../tool/types.ts";
import type { ApprovalResponse, Responder } from "../permission/types.ts";
import type { Environment } from "../tool/environment.ts";
import type { FrameEnvironments } from "../tool/environment-table.ts";
import type { BackgroundSpawner } from "../tool/background.ts";
import type { QuestionResponder } from "../tool/questions.ts";
import type { ChatModel } from "../llm/define-model.ts";
import { type Logger, logDataPolicy, noopLogger } from "../logging/index.ts";
import { ToolScheduler } from "./scheduler.ts";
import type { LoopEventDispatcher } from "./events.ts";
import type {
  BatchResume,
  HandoffSignal,
  LoopHooks,
  PendingApprovalInterrupt,
  PendingInputInterrupt,
  PendingInterrupt,
  ToolCallEnvironment,
} from "./types.ts";
import {
  ToolSuspendSignal,
  isToolInterruptionSignal,
  isToolSuspendSignal,
  type InterruptionState,
  type ToolCallSuspension,
} from "./interruption.ts";

/** After abort, how long a tool may still settle before we synthesize an error result. */
const GRACE_TIMEOUT_MS = 2_000;

export interface ToolCallStepContext {
  readonly turnId: string;
  readonly stepNumber: number;
  readonly address?: string;
  readonly signal: AbortSignal;
  readonly model: ChatModel;
  readonly environment: Environment;
  /**
   * The environments this frame can address. An explicit target must be reachable even
   * when the frame has only its home.
   */
  readonly environments?: FrameEnvironments;
  readonly tools: ReadonlyMap<string, Tool>;
  /** Explains a call to a name absent from `tools` (e.g. an unloaded deferred tool). */
  readonly describeUnknownTool?: (name: string) => string | undefined;
  readonly hooks?: LoopHooks;
  readonly background?: BackgroundSpawner;
  /** Client interactive-question channel, forwarded into the tool run context (AskUserQuestion). */
  readonly responder?: QuestionResponder;
  /** Host application context (`RunOptions.context`); forwarded to both tool contexts as `context`. */
  readonly hostContext?: unknown;
  /** Surfaces each tool result the moment it lands (the unified loop event out). */
  readonly dispatchEvent?: LoopEventDispatcher;
  readonly logger?: Logger;
  /** Present when re-running a previously interrupted batch (HITL resume). */
  readonly resume?: BatchResume;
  /**
   * The run's approval answers by tool call id — the table the authorize hook consults. Shared
   * with the runner (the same object), so a nested call handed an answer can add it here and
   * be authorized through the ordinary audited path.
   */
  readonly answers?: Record<string, ApprovalResponse>;
  /** The calls under this step were made by a running tool, not by the model. */
  readonly nested?: boolean;
}

export interface ToolBatchResult {
  readonly results: readonly ToolResultMessage[];
  readonly stopTurn: boolean;
  readonly pending?: readonly PendingInterrupt[];
  readonly handoff?: HandoffSignal;
  readonly suspensions?: readonly ToolCallSuspension[];
}

type PreparedCall =
  | { readonly kind: "result"; readonly call: ToolCall; readonly result: ToolResult }
  | { readonly kind: "interrupt"; readonly call: ToolCall; readonly pending: PendingApprovalInterrupt }
  // A previously suspended call whose answer has not arrived: frozen as-is (state kept),
  // never executed, re-emitted on the next pause. The framework re-parks it so tools
  // don't have to re-suspend themselves on partial resumes.
  | { readonly kind: "repark"; readonly call: ToolCall; readonly pending: PendingInputInterrupt }
  | {
      readonly kind: "run";
      readonly call: ToolCall;
      readonly tool: Tool;
      readonly plan: ToolPlan;
      readonly args: unknown;
      /** Continuation of a suspended call being re-run with its answer. */
      readonly resumed?: ToolResumeContext;
      /** Where the call runs, when the frame has several environments. Fixed at prepare time:
       *  resolve and run see the same instance. */
      readonly callEnv?: ToolCallEnvironment;
    };

type CallOutcome =
  | { readonly kind: "result"; readonly result: ToolResult }
  | { readonly kind: "suspension"; readonly state: InterruptionState }
  | { readonly kind: "input"; readonly pending: PendingInputInterrupt };

export async function runToolCallBatch(step: ToolCallStepContext, message: AssistantMessage): Promise<ToolBatchResult> {
  const calls = message.content.filter((part): part is ToolCall => part.type === "toolCall");
  return runCalls(step, calls);
}

export async function runCalls(step: ToolCallStepContext, calls: readonly ToolCall[]): Promise<ToolBatchResult> {
  // Phase A — resolve + authorize, sequentially in provider order.
  const prepared: PreparedCall[] = [];
  for (const call of calls) {
    prepared.push(await prepareCall(step, call));
  }

  // If any call needs approval, suspend the whole batch (reify + bubble) — run nothing.
  // Re-parked input suspensions ride along so the paused frame stays complete.
  const approvalPending = prepared
    .filter((p): p is Extract<PreparedCall, { kind: "interrupt" | "repark" }> => p.kind === "interrupt" || p.kind === "repark")
    .map((p) => p.pending);
  if (approvalPending.some((p) => p.kind === "approval")) {
    return { results: [], stopTurn: false, pending: approvalPending };
  }

  // tool.call.started (provider order) — fired for every call that will actually execute.
  for (const p of prepared) {
    if (p.kind === "repark") continue;
    const startArgs = p.kind === "run" ? p.args : p.call.arguments;
    const environment = p.kind === "run" ? p.callEnv?.name : undefined;
    step.dispatchEvent?.({ type: "tool.call.started", toolCallId: p.call.id, toolName: p.call.name, args: startArgs, ...(environment !== undefined ? { environment } : {}) });
  }

  // Phase B — run the runnable ones, scheduled by resource conflict.
  const scheduler = new ToolScheduler<CallOutcome>();
  const outcomes = await Promise.all(
    prepared.map((p) => {
      if (p.kind === "result") return Promise.resolve({ kind: "result", result: p.result } satisfies CallOutcome);
      if (p.kind === "repark") return Promise.resolve({ kind: "input", pending: p.pending } satisfies CallOutcome);
      // (interrupt kind is impossible here — handled above)
      const run = p as Extract<PreparedCall, { kind: "run" }>;
      return scheduler.add({
        accesses: run.plan.accesses ?? ToolAccesses.all(),
        start: async () => ({ result: runAndFinalize(step, run) }),
      });
    }),
  );

  // Detect a handoff (first run plan flagged as one, in provider order).
  let handoff: HandoffSignal | undefined;
  for (let i = 0; i < prepared.length; i++) {
    const p = prepared[i]!;
    const outcome = outcomes[i]!;
    if (p.kind === "run" && p.plan.handoff && outcome.kind === "result" && !outcome.result.isError) {
      handoff = {
        toolName: p.call.name,
        toolCallId: p.call.id,
        targetAgentName: p.plan.handoff.targetAgentName,
        args: p.args,
      };
      break;
    }
  }

  const stopTurn = outcomes.some(
    (outcome, i) =>
      outcome.kind === "result" &&
      (outcome.result.stopTurn === true || planOf(prepared[i])?.stopBatchAfterThis === true),
  );
  // Tool tasks may finish out of order; results are dispatched in provider order so each
  // tool call gets a paired result event (drives incremental tool.result).
  const resultMessages: ToolResultMessage[] = [];
  const resultEnvironments = new Map<string, string>();
  const suspensions: ToolCallSuspension[] = [];
  const inputPending: PendingInputInterrupt[] = [];
  for (let i = 0; i < outcomes.length; i++) {
    const outcome = outcomes[i]!;
    if (outcome.kind === "suspension") {
      suspensions.push({ toolCallId: calls[i]!.id, state: outcome.state });
      step.dispatchEvent?.({ type: "tool.suspended", toolCallId: calls[i]!.id, toolName: calls[i]!.name });
    } else if (outcome.kind === "input") {
      inputPending.push(outcome.pending);
      // Re-parked calls stay frozen — only a fresh suspension is news.
      if (prepared[i]!.kind !== "repark") {
        step.dispatchEvent?.({ type: "tool.suspended", toolCallId: calls[i]!.id, toolName: calls[i]!.name, request: outcome.pending.request });
      }
    } else {
      resultMessages.push(toResultMessage(calls[i]!, outcome.result));
      const p = prepared[i]!;
      if (p.kind === "run" && p.callEnv !== undefined) resultEnvironments.set(p.call.id, p.callEnv.name);
    }
  }
  for (const result of resultMessages) {
    const environment = resultEnvironments.get(result.toolCallId);
    step.dispatchEvent?.({
      type: "tool.result",
      toolCallId: result.toolCallId,
      toolName: result.toolName,
      result: { content: result.content, isError: result.isError, details: result.details },
      isError: result.isError ?? false,
      ...(environment !== undefined ? { environment } : {}),
    });
  }
  return {
    results: resultMessages,
    stopTurn,
    handoff,
    ...(inputPending.length > 0 ? { pending: inputPending } : {}),
    ...(suspensions.length > 0 ? { suspensions } : {}),
  };
}

async function prepareCall(step: ToolCallStepContext, call: ToolCall): Promise<PreparedCall> {
  let args: unknown = call.arguments;
  const tool = step.tools.get(call.name);

  // ⓪ Resume disposition — a call that suspended for input either re-runs with its answer
  //   (resumed context) or is re-parked untouched until the answer arrives.
  let resumed: ToolResumeContext | undefined;
  if (step.resume) {
    const entry = step.resume.pending.find((p) => p.toolCallId === call.id);
    if (entry?.kind === "input") {
      if (!Object.hasOwn(step.resume.inputAnswers, call.id)) return { kind: "repark", call, pending: entry };
      resumed = { state: entry.state, answer: step.resume.inputAnswers[call.id] };
    }
  }

  // ⓪½ Target — an environment-scoped call in a multi-environment frame names where it runs.
  //   Settled before any hook sees the call, and never changed after: approval, resume and
  //   execution all go to this one environment.
  const selected = selectCallEnvironment(step, tool, call.name, args);
  if ("error" in selected) return { kind: "result", call, result: errorResult(selected.error) };
  args = selected.args;
  const callEnv = selected.callEnv;

  // ① prepareToolExecution — input guardrail / arg rewrite / early block.
  if (step.hooks?.prepareToolExecution) {
    const prep = await step.hooks.prepareToolExecution({
      turnId: step.turnId,
      stepNumber: step.stepNumber,
      address: step.address,
      signal: step.signal,
      model: step.model,
      toolCall: call,
      tool,
      args,
      ...(callEnv !== undefined ? { environment: callEnv } : {}),
    });
    if (prep?.syntheticResult) return { kind: "result", call, result: prep.syntheticResult };
    if (prep?.block === true) {
      return { kind: "result", call, result: errorResult(prep.reason ?? "blocked", prep.terminate === true, prep.blockDetails) };
    }
    if (prep && "updatedArgs" in prep && prep.updatedArgs !== undefined) {
      // A hook may rewrite the arguments but not move the call: the target was settled above.
      args = callEnv !== undefined ? withoutTarget(prep.updatedArgs) : prep.updatedArgs;
    }
  }

  if (!tool) {
    const reason = step.describeUnknownTool?.(call.name) ?? `unknown tool: ${call.name}`;
    return { kind: "result", call, result: errorResult(reason) };
  }

  // Phase 1 — resolve to a plan (a throw becomes an error result).
  let plan: ToolPlan;
  try {
    plan = await tool.resolve(args, {
      turnId: step.turnId,
      toolCallId: call.id,
      signal: step.signal,
      environment: callEnv?.environment ?? step.environment,
      ...(callEnv !== undefined ? { environmentName: callEnv.name } : {}),
      ...(step.hostContext !== undefined ? { context: step.hostContext } : {}),
    });
  } catch (error) {
    if (isToolSuspendSignal(error)) {
      return { kind: "result", call, result: errorResult("suspend() is only available during tool execution (plan.run), not resolve().") };
    }
    if (error instanceof z.ZodError) {
      return { kind: "result", call, result: errorResult(`Invalid arguments for ${call.name}: ${describeIssues(error.issues).join("; ")}`) };
    }
    return { kind: "result", call, result: errorResult(messageOf(error)) };
  }
  if (callEnv !== undefined) plan = withEnvironmentAccesses(plan, callEnv.identity);

  if (step.hooks?.authorizeToolExecution) {
    const decision = await step.hooks.authorizeToolExecution({
      turnId: step.turnId,
      stepNumber: step.stepNumber,
      address: step.address,
      signal: step.signal,
      model: step.model,
      toolCall: call,
      tool,
      args,
      plan,
      ...(callEnv !== undefined ? { environment: callEnv } : {}),
      onReview: (phase) => {
        void step.dispatchEvent?.({ type: `tool.review.${phase}`, toolCallId: call.id, toolName: call.name });
      },
    });
    if (decision?.interrupt) return { kind: "interrupt", call, pending: decision.interrupt };
    if (decision?.syntheticResult) return { kind: "result", call, result: decision.syntheticResult };
    if (decision?.block === true) return { kind: "result", call, result: errorResult(decision.reason ?? "denied", false, decision.blockDetails) };
  }

  return { kind: "run", call, tool, plan, args, resumed, ...(callEnv !== undefined ? { callEnv } : {}) };
}

/**
 * Settle where an environment-scoped call runs: its `target`, else the frame's home. The
 * argument is taken out either way, so the tool never sees it.
 */
function selectCallEnvironment(
  step: ToolCallStepContext,
  tool: Tool | undefined,
  toolName: string,
  args: unknown,
): { readonly args: unknown; readonly callEnv?: ToolCallEnvironment } | { readonly error: string } {
  const frame = step.environments;
  if (frame === undefined || tool?.environmentScoped !== true) return { args };
  let name = frame.home;
  let rest = args;
  if (isPlainObject(args) && Object.hasOwn(args, "target")) {
    const target = args["target"];
    rest = withoutTarget(args);
    if (target !== undefined && target !== null) {
      if (typeof target !== "string") return { error: `Invalid arguments for ${toolName}: target: expected an environment name (string)` };
      name = target;
    }
  }
  const entry = frame.reachable.get(name);
  if (entry === undefined && frame.declared.includes(name)) {
    return {
      error: `Environment "${name}" is not reachable from this agent, so ${toolName} cannot run there. Nothing was run. This agent can run on: ${[...frame.reachable.keys()].join(", ")}.`,
    };
  }
  if (entry === undefined) {
    return {
      error: `Unknown environment "${name}" for ${toolName}. Available environments: ${[...frame.reachable.keys()].join(", ")}. Omit target to run on "${frame.home}".`,
    };
  }
  if (!entry.available) {
    // Declared but not connected in this open: refuse rather than fall back to another machine.
    return { error: `Environment "${name}" is not connected right now, so ${toolName} cannot run there. Nothing was run. Use another environment or ask the user to reconnect "${name}".` };
  }
  // Single-environment calls keep the existing event, approval and scheduling semantics.
  if (frame.declared.length === 1) return { args: rest };
  return {
    args: rest,
    callEnv: { name, environment: entry.environment, identity: entry.identity, root: name === frame.root },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function withoutTarget(args: unknown): unknown {
  if (!isPlainObject(args) || !Object.hasOwn(args, "target")) return args;
  const { target: _target, ...rest } = args;
  return rest;
}

/**
 * Stamp the call's environment identity on what its plan touches, so the scheduler lets calls
 * in different environments run side by side. An undeclared plan (`all`) becomes "all of THIS
 * environment" — the tool works on `ctx.environment` and nothing else.
 */
function withEnvironmentAccesses(plan: ToolPlan, identity: string): ToolPlan {
  const accesses = (plan.accesses ?? ToolAccesses.all()).map((access) => ({ ...access, environment: identity }));
  return { ...plan, accesses };
}

async function runAndFinalize(
  step: ToolCallStepContext,
  run: Extract<PreparedCall, { kind: "run" }>,
): Promise<CallOutcome> {
  const { call, tool, plan, args, resumed, callEnv } = run;
  const logger = step.logger ?? noopLogger;
  logger.log("debug", "tool invoke", logDataPolicy.dontLogToolData
    ? { tool: call.name, toolCallId: call.id }
    : { tool: call.name, toolCallId: call.id, args });

  // ③ execute (phase 2). A per-call detach trigger (fired via `background.detach(toolCallId)`)
  // lets a running detachable tool move its live work into a background task; unregistered
  // the moment the call leaves the foreground.
  const detachSignal = step.background?.registerDetachable?.(call.id);
  let result: ToolResult;
  try {
    try {
      const executePromise = plan.run({
        turnId: step.turnId,
        toolCallId: call.id,
        signal: step.signal,
        environment: callEnv?.environment ?? step.environment,
        ...(callEnv !== undefined ? { environmentName: callEnv.name } : {}),
        ...(step.address !== undefined ? { address: step.address } : {}),
        background: step.background,
        dispatch: createNestedDispatcher(step, call),
        responder: step.responder,
        ...(step.hostContext !== undefined ? { context: step.hostContext } : {}),
        ...(detachSignal !== undefined ? { detachSignal } : {}),
        ...(step.nested === true ? { nested: true } : {}),
        suspend: (request: ToolInputRequest, state?: unknown): never => {
          throw new ToolSuspendSignal(request, snapshotSuspendState(call.name, state));
        },
        resumed,
        // Live progress → tool.progress (the unified dispatcher carries it out). A tool signals
        // it has entered its detachable window via a `custom/detachable` update, which we lift to
        // the first-class `tool.detachable` event (the UI's cue to offer "move to background").
        onUpdate: (update) => {
          if (step.signal.aborted) return;
          if (update.kind === "custom" && update.customKind === "detachable") {
            step.dispatchEvent?.({ type: "tool.detachable", toolCallId: call.id, toolName: call.name });
            return;
          }
          step.dispatchEvent?.({ type: "tool.progress", toolCallId: call.id, toolName: call.name, args, update });
        },
      });
      result = await raceExecuteWithGraceTimeout(executePromise, step.signal, call.name);
    } catch (error) {
      if (isToolInterruptionSignal(error)) return { kind: "suspension", state: error.state };
      if (isToolSuspendSignal(error)) {
        return {
          kind: "input",
          pending: { kind: "input", toolCallId: call.id, toolName: call.name, request: error.request, state: error.state },
        };
      }
      result = errorResult(messageOf(error));
    }
  } finally {
    step.background?.unregisterDetachable?.(call.id);
  }

  // ④ finalizeToolResult — output guardrail / redact.
  if (step.hooks?.finalizeToolResult) {
    const finalized = await step.hooks.finalizeToolResult({
      turnId: step.turnId,
      stepNumber: step.stepNumber,
      address: step.address,
      signal: step.signal,
      model: step.model,
      toolCall: call,
      tool,
      args,
      result,
      ...(callEnv !== undefined ? { environment: callEnv } : {}),
    });
    if (finalized) result = finalized;
  }

  logger.log(result.isError === true ? "warn" : "debug", "tool result", logDataPolicy.dontLogToolData
    ? { tool: call.name, toolCallId: call.id, isError: result.isError === true }
    : { tool: call.name, toolCallId: call.id, isError: result.isError === true, result: result.content });
  return { kind: "result", result };
}

/**
 * The `ToolRunContext.dispatch` a running tool receives: run other tools as NESTED calls of
 * `parent`, through the very pipeline a model-issued call takes (`prepareCall` →
 * `runAndFinalize`), so a program the model wrote cannot reach a tool without the permissions
 * and hooks a direct call would face. Nested calls of one parent are scheduled against each
 * other by resource conflict — the batch's own rule — and their events carry `parentToolCallId`.
 *
 * An approval a nested call needs is asked in place when the run has a live approver (the
 * responder answers inline, as the runner does for a top-level batch): the nested call waits for
 * the answer while the rest of the program keeps running. `tool.call.started` goes out BEFORE the
 * question, so a client has the call — name, arguments, parent — to hang the approval on.
 *
 * What a nested call cannot do is pause the turn. An approval with no live approver, or a tool
 * that suspends for input, comes back as an error result instead of interrupting: the batch that
 * owns the turn is already running, and re-running a program to resume it would repeat its side
 * effects. The parent's `signal` is the nested call's signal, so aborting the parent aborts
 * everything under it.
 */
function createNestedDispatcher(step: ToolCallStepContext, parent: ToolCall): NestedToolDispatcher {
  // A nested call is never a resume: `step.resume` belongs to the interrupted batch, not to
  // calls made from inside it.
  const nestedStep: ToolCallStepContext = { ...step, resume: undefined, nested: true };
  const scheduler = new ToolScheduler<CallOutcome>();
  let sequence = 0;
  return {
    schemas: [...step.tools.values()].map((tool) => tool.schema),
    async call(name, args, options) {
      sequence += 1;
      const call: ToolCall = {
        type: "toolCall",
        id: `${parent.id}:code:${String(sequence)}`,
        name,
        arguments: (args ?? {}) as JsonObject,
      };
      if (step.signal.aborted) return errorResult(`nested call to ${name} not dispatched: the run was aborted`);
      // An answer the caller obtained for this very call (it paused, the user answered, the
      // program re-ran): file it where a resumed batch's answers live, so the authorize hook
      // records and applies it like any other.
      if (options?.approval !== undefined && step.answers !== undefined) step.answers[call.id] = options.approval;
      let prepared = await prepareCall(nestedStep, call);
      let announced = false;
      const approver = liveApproverOf(step.responder);
      if (prepared.kind === "interrupt" && approver !== undefined && step.answers !== undefined) {
        // Ask now, as the runner does for a live top-level batch, then authorize again with the
        // answer filed — the same audited path a resumed batch's answers take.
        const pending = prepared.pending;
        await step.dispatchEvent?.({ type: "tool.call.started", toolCallId: call.id, toolName: name, args: call.arguments, parentToolCallId: parent.id, ...(pending.environment !== undefined ? { environment: pending.environment } : {}) });
        announced = true;
        step.answers[call.id] = await approver.requestApproval(
          {
            toolCallId: call.id,
            toolName: name,
            approvalRule: pending.approvalRule,
            ...(pending.display !== undefined ? { display: pending.display } : {}),
            ...(pending.environment !== undefined ? { environment: pending.environment } : {}),
          },
          { signal: step.signal },
        );
        prepared = await prepareCall(nestedStep, call);
      }
      if (prepared.kind === "interrupt" || prepared.kind === "repark") {
        const pending = prepared.pending;
        const result: NestedCallResult = {
          ...errorResult(
            `${name} requires the user's approval, which cannot be requested from inside a nested call. Call the tool directly.`,
          ),
          ...(pending.kind === "approval"
            ? {
                interrupt: {
                  toolCallId: call.id,
                  toolName: name,
                  approvalRule: pending.approvalRule,
                  ...(pending.policyName !== undefined ? { policyName: pending.policyName } : {}),
                  ...(pending.display !== undefined ? { display: pending.display } : {}),
                },
              }
            : {}),
        };
        // A call already announced must not be left running in the client's view.
        if (announced) {
          step.dispatchEvent?.({ type: "tool.result", toolCallId: call.id, toolName: name, result: { content: result.content, isError: true }, isError: true, parentToolCallId: parent.id });
        }
        return result;
      }
      if (!announced) {
        step.dispatchEvent?.({
          type: "tool.call.started",
          toolCallId: call.id,
          toolName: name,
          args: prepared.kind === "run" ? prepared.args : call.arguments,
          parentToolCallId: parent.id,
          ...(prepared.kind === "run" && prepared.callEnv !== undefined ? { environment: prepared.callEnv.name } : {}),
        });
      }
      let result: ToolResult;
      if (prepared.kind === "result") {
        result = prepared.result;
      } else {
        const outcome = await scheduler.add({
          accesses: prepared.plan.accesses ?? ToolAccesses.all(),
          start: async () => ({ result: runAndFinalize(nestedStep, prepared) }),
        });
        result = outcome.kind === "result"
          ? outcome.result
          : errorResult(
              `${name} suspended for the user's input, which cannot be answered from inside a nested call. Call the tool directly.`,
            );
      }
      step.dispatchEvent?.({
        type: "tool.result",
        toolCallId: call.id,
        toolName: name,
        result: { content: result.content, isError: result.isError, details: result.details },
        isError: result.isError ?? false,
        parentToolCallId: parent.id,
        ...(prepared.kind === "run" && prepared.callEnv !== undefined ? { environment: prepared.callEnv.name } : {}),
      });
      return result;
    },
  };
}

/**
 * The responder, when it can answer an approval inline right now. The step carries it typed as
 * the question channel (that is all a tool's run context gets); the runner hands in its full
 * `Responder`, and `isLiveApprover() === false` means approvals go durable instead.
 */
function liveApproverOf(responder: QuestionResponder | undefined): Responder | undefined {
  if (responder === undefined || !("requestApproval" in responder) || typeof responder.requestApproval !== "function") return undefined;
  const approver = responder as Responder;
  return (approver.isLiveApprover?.() ?? true) ? approver : undefined;
}

function planOf(p: PreparedCall | undefined): ToolPlan | undefined {
  return p?.kind === "run" ? p.plan : undefined;
}

function errorResult(text: string, stopTurn = false, details?: unknown): ToolResult {
  return {
    content: [{ type: "text", text }],
    isError: true,
    ...(stopTurn ? { stopTurn: true } : {}),
    ...(details !== undefined ? { details } : {}),
  };
}

/**
 * Continuation state persists inside the interruption state (session KV), so it must be a
 * JSON value. Snapshot it at the suspend point: fail-fast on unserializable state (in the
 * tool author's face, with the tool named) instead of at persistence time, and freeze the
 * value so later mutations by the tool can't leak into the checkpoint.
 */
function snapshotSuspendState(toolName: string, state: unknown): unknown {
  if (state === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(state)) as unknown;
  } catch (error) {
    throw new Error(`Tool "${toolName}" suspend() state must be JSON-serializable: ${messageOf(error)}`);
  }
}

/**
 * Race a tool's execution against a post-abort grace window. A tool that ignores the
 * abort signal may never settle; after abort we wait GRACE_TIMEOUT_MS, then resolve with
 * a synthetic error result so the turn can finish instead of hanging.
 */
async function raceExecuteWithGraceTimeout(
  executePromise: Promise<ToolResult>,
  signal: AbortSignal,
  toolName: string,
): Promise<ToolResult> {
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const graceSentinel = new Promise<ToolResult>((resolve) => {
    const armTimer = (): void => {
      graceTimer = setTimeout(
        () => resolve(errorResult(`Tool "${toolName}" aborted by grace timeout (${GRACE_TIMEOUT_MS}ms)`)),
        GRACE_TIMEOUT_MS,
      );
    };
    if (signal.aborted) armTimer();
    else {
      onAbort = armTimer;
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    return await Promise.race([executePromise, graceSentinel]);
  } finally {
    if (graceTimer !== undefined) clearTimeout(graceTimer);
    if (onAbort !== undefined) {
      try {
        signal.removeEventListener("abort", onAbort);
      } catch {
        // some AbortSignal polyfills lack removeEventListener
      }
    }
  }
}

function toResultMessage(call: ToolCall, result: ToolResult): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: call.id,
    toolName: call.name,
    content: result.content,
    // Tool details are persisted as JSON; pi now types that contract.
    details: result.details as JsonValue | undefined,
    isError: result.isError ?? false,
    timestamp: Date.now(),
  };
}

/** One `field: problem` line per issue; a union reports what its branches wanted, not "Invalid input". */
function describeIssues(issues: readonly z.core.$ZodIssue[], parentPath: readonly PropertyKey[] = []): string[] {
  return issues.flatMap((issue) => {
    const path = [...parentPath, ...issue.path];
    if (issue.code === "invalid_union" && issue.errors.length > 0) {
      const branches = issue.errors.map((branch) => describeIssues(branch, path).join(", "));
      return [[...new Set(branches)].join(" OR ")];
    }
    return [`${path.map(String).join(".") || "arguments"}: ${issue.message}`];
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
