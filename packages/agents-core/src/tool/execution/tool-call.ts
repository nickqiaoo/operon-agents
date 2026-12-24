import { ToolExecution } from "./tool-execution.ts";
import { limitToolResult } from "./tool-result-limit.ts";
import { mcpContractOf } from "../identity.ts";
import { isDeepStrictEqual } from "node:util";
import { permissionDenialDetails } from "../../permission/denial.ts";
import { z } from "zod";
import { describeIssues } from "../describe-issues.ts";
import type { JsonObject, JsonValue, ToolCall, ToolResultMessage } from "../../protocol/index.ts";
import { ToolAccesses } from "../access.ts";
import type { NestedCallResult, NestedToolDispatcher, Tool, ToolInputRequest, ToolPlan, ToolResult, ToolResumeContext } from "../types.ts";
import type { ApprovalResponse, Responder } from "../../permission/types.ts";
import type { ChatModel } from "../../llm/define-model.ts";
import type { BackgroundSpawner } from "../background.ts";
import type { Environment } from "../environment.ts";
import { defaultEnvironmentIdentity, type FrameEnvironments } from "../environment-table.ts";
import type { QuestionResponder } from "../questions.ts";
import { logDataPolicy, noopLogger, type Logger } from "../../logging/index.ts";
import type { AgentEventBody } from "../../events/events.ts";
import { ToolScheduler } from "./scheduler.ts";
import type {
  BatchResume,
  HandoffSignal,
  LoopHooks,
  PendingApprovalInterrupt,
  PendingInputInterrupt,
  PendingInterrupt,
  ToolCallEnvironment,
  ReviewedToolInput,
  ToolReviewResult,
  ResolvedToolExecutionHookContext,
} from "../../conversation/types.ts";
import {
  ToolSuspendSignal,
  newInterruptionId,
  isToolInterruptionSignal,
  isToolSuspendSignal,
  type InterruptionState,
  type ToolCallSuspension,
} from "../../conversation/interruption.ts";

/** What tool calls run on. The same for every call of a turn. */
export interface ToolCallInput {
  readonly turnId: string;
  readonly address?: string;
  readonly signal: AbortSignal;
  readonly model: ChatModel;
  readonly environment: Environment;
  /**
   * The environments this frame can address. An explicit target must be reachable even
   * when the frame has only its home.
   */
  readonly environments?: FrameEnvironments;
  readonly background?: BackgroundSpawner;
  /** Client interactive-question channel; forwarded to tool contexts (AskUserQuestion). */
  readonly responder?: QuestionResponder;
  /** Host application context (`RunOptions.context`); forwarded to both tool contexts as `context`. */
  readonly hostContext?: unknown;
  readonly hooks?: LoopHooks;
  /**
   * Where the calls' events go. The promise resolves once the event is published. Most emitters
   * fire and forget; one that must order something after delivery (a nested call announced
   * before its approval is asked) awaits it.
   */
  readonly dispatchEvent?: (event: AgentEventBody) => void | Promise<void>;
  readonly logger?: Logger;
  /**
   * The run's approval answers by tool call id — the table the authorize hook consults. Shared
   * with the turn (the same object), so a nested call handed an answer can add it here and
   * be authorized through the ordinary audited path.
   */
  readonly answers?: Record<string, ApprovalResponse>;
}

export interface ToolCallStepContext {
  readonly input: ToolCallInput;
  readonly stepNumber: number;
  readonly tools: ReadonlyMap<string, Tool>;
  /** Explains a call to a name absent from `tools` (e.g. an unloaded deferred tool). */
  readonly describeUnknownTool?: (name: string) => string | undefined;
  readonly onToolCall?: () => void;
  /** Only when re-running a previously interrupted batch (HITL resume), never for later steps. */
  readonly resume?: BatchResume;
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
      readonly reviewed?: Extract<ReviewedToolInput, { kind: "reviewed" }>;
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

/** Some calls wait for a person, or for a subagent that does. */
export function isPaused(batch: ToolBatchResult): boolean {
  return (batch.pending?.length ?? 0) > 0 || (batch.suspensions?.length ?? 0) > 0;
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
  const first = approvalPending.findIndex((p) => p.kind === "approval");
  if (first !== -1) {
    // Approval suspends the entire batch. Preserve sibling vetoes and rewrites as
    // well, including one-shot hooks. Store the batch once on its first approval.
    const reviewed: ReviewedToolInput[] = [];
    for (const p of prepared) {
      if (p.kind === "result" && p.result.isError) {
        reviewed.push({ kind: "blocked", toolCallId: p.call.id, toolName: p.call.name, result: p.result });
      } else if (p.kind === "run" && p.reviewed) {
        reviewed.push(p.reviewed);
      } else if (p.kind === "interrupt" && p.pending.reviewed) {
        reviewed.push(...p.pending.reviewed);
      }
    }
    const pending = reviewed.length === 0 ? approvalPending : approvalPending.map((p, i) => {
      if (p.kind !== "approval") return p;
      return { ...p, reviewed: i === first ? reviewed : undefined };
    });
    return { results: [], stopTurn: false, pending };
  }

  // tool.call.started (provider order) — fired for every call that will actually execute.
  for (const p of prepared) {
    if (p.kind === "repark") continue;
    const startArgs = p.kind === "run" ? p.args : p.call.arguments;
    const environment = p.kind === "run" ? p.callEnv?.name : undefined;
    step.input.dispatchEvent?.({
      type: "tool.call.started", toolCallId: p.call.id, toolName: p.call.name, args: startArgs,
      ...(p.kind === "run" && p.plan.controlFlow ? { controlFlow: true } : {}),
      ...(environment !== undefined ? { environment } : {}),
    });
  }

  // Each result is announced the moment it is there: waiting for the slowest sibling would leave
  // a watcher looking at calls that finished long ago. The history below stays in provider order.
  const announce = (p: PreparedCall, outcome: CallOutcome): void => {
    if (outcome.kind !== "result") return;
    announceResult(step.input, toResultMessage(p.call, outcome.result), p.kind === "run" ? p.callEnv?.name : undefined);
  };

  // Phase B — run the runnable ones, scheduled by resource conflict.
  const scheduler = new ToolScheduler<CallOutcome>();
  const outcomes = await Promise.all(
    prepared.map((p) => {
      if (p.kind === "result") {
        const outcome = { kind: "result", result: p.result } satisfies CallOutcome;
        announce(p, outcome);
        return Promise.resolve(outcome);
      }
      if (p.kind === "repark") return Promise.resolve({ kind: "input", pending: p.pending } satisfies CallOutcome);
      // (interrupt kind is impossible here — handled above)
      const run = p as Extract<PreparedCall, { kind: "run" }>;
      return scheduler.add({
        accesses: run.plan.accesses ?? ToolAccesses.all(),
        start: async () => ({ result: runAndFinalize(step, run) }),
      }).then((outcome) => {
        announce(p, outcome);
        return outcome;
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
  const resultMessages: ToolResultMessage[] = [];
  const suspensions: ToolCallSuspension[] = [];
  const inputPending: PendingInputInterrupt[] = [];
  for (let i = 0; i < outcomes.length; i++) {
    const outcome = outcomes[i]!;
    if (outcome.kind === "suspension") {
      suspensions.push({ toolCallId: calls[i]!.id, state: outcome.state });
      step.input.dispatchEvent?.({ type: "tool.suspended", toolCallId: calls[i]!.id, toolName: calls[i]!.name });
    } else if (outcome.kind === "input") {
      inputPending.push(outcome.pending);
      // Re-parked calls stay frozen — only a fresh suspension is news.
      if (prepared[i]!.kind !== "repark") {
        step.input.dispatchEvent?.({ type: "tool.suspended", toolCallId: calls[i]!.id, toolName: calls[i]!.name, request: outcome.pending.request });
      }
    } else {
      resultMessages.push(toResultMessage(calls[i]!, outcome.result));
    }
  }
  return {
    results: resultMessages,
    stopTurn,
    handoff,
    ...(inputPending.length > 0 ? { pending: inputPending } : {}),
    ...(suspensions.length > 0 ? { suspensions } : {}),
  };
}

/** Answer calls that will not run, so none is left without a result. */
export function refuseCalls(
  input: Pick<ToolCallInput, "dispatchEvent">, calls: readonly ToolCall[], reason: string,
): ToolResultMessage[] {
  return calls.map((call) => {
    input.dispatchEvent?.({ type: "tool.call.started", toolCallId: call.id, toolName: call.name, args: call.arguments });
    const result = toResultMessage(call, errorResult(reason));
    announceResult(input, result);
    return result;
  });
}

function announceResult(input: Pick<ToolCallInput, "dispatchEvent">, result: ToolResultMessage, environment?: string): void {
  input.dispatchEvent?.({
    type: "tool.result",
    toolCallId: result.toolCallId,
    toolName: result.toolName,
    result: { content: result.content, isError: result.isError, details: result.details },
    isError: result.isError ?? false,
    ...(environment !== undefined ? { environment } : {}),
  });
}

async function prepareCall(
  step: ToolCallStepContext, call: ToolCall,
  rewrite?: { review: ToolReviewResult; phase: "before" | "request" },
): Promise<PreparedCall> {
  let args: unknown = call.arguments;
  const tool = step.tools.get(call.name);

  // ⓪ Resume disposition — a call that suspended for input either re-runs with its answer
  //   (resumed context) or is re-parked untouched until the answer arrives.
  let resumed: ToolResumeContext | undefined;
  const entry = step.resume?.pending.find((p) => p.toolCallId === call.id);
  if (step.resume) {
    if (entry?.kind === "input") {
      if (!Object.hasOwn(step.resume.inputAnswers, call.id)) return { kind: "repark", call, pending: entry };
      resumed = { state: entry.state, answer: step.resume.inputAnswers[call.id] };
    }
  }

  // ⓪½ Target — an environment-scoped call in a multi-environment frame names where it runs.
  //   Settled before any hook sees the call, and never changed after: approval, resume and
  //   execution all go to this one environment.
  const selected = selectCallEnvironment(step, tool, call.name, args);
  const callEnv = "error" in selected ? undefined : selected.callEnv;
  // Resolution failures never reach runAndFinalize. Report the input that failed,
  // including an invalid rewrite, without running tool-output transforms.
  const fail = async (reason: string, stopTurn = false, details?: unknown): Promise<PreparedCall> => {
    const response = await step.input.hooks?.reviewToolCall?.({
      phase: "failed", turnId: step.input.turnId, stepNumber: step.stepNumber, address: step.input.address,
      signal: step.input.signal, model: step.input.model, toolCall: call, tool, args, environment: callEnv, reason,
    });
    const text = response?.additionalContext ? reason + "\n" + response.additionalContext : reason;
    return { kind: "result", call, result: errorResult(text, stopTurn || response?.terminate, details) };
  };
  if ("error" in selected) return fail(selected.error);
  args = selected.args;

  const batch = step.resume?.pending.find((p): p is PendingApprovalInterrupt => p.kind === "approval" && !!p.reviewed);
  const snapshot = entry?.kind === "input" ? entry.reviewed : batch?.reviewed?.find((p) => p.toolCallId === call.id);
  if (snapshot && snapshot.toolName !== call.name) return fail("Tool changed after review.");
  if (snapshot?.kind === "blocked") return { kind: "result", call, result: snapshot.result };
  // The original target is immutable. A changed input goes back through guardrails,
  // schema validation, plan resolution, resource scheduling and authorization.
  if (snapshot) args = structuredClone(snapshot.args);
  if (rewrite) args = callEnv ? withoutTarget(rewrite.review.updatedInput) : rewrite.review.updatedInput;

  // ① prepareToolExecution — input guardrail / arg rewrite / early block.
  if (step.input.hooks?.prepareToolExecution) {
    const prep = await step.input.hooks.prepareToolExecution({
      turnId: step.input.turnId,
      stepNumber: step.stepNumber,
      address: step.input.address,
      signal: step.input.signal,
      model: step.input.model,
      toolCall: call,
      tool,
      args,
      ...(callEnv !== undefined ? { environment: callEnv } : {}),
    });
    if (prep?.syntheticResult) return { kind: "result", call, result: prep.syntheticResult };
    if (prep?.block === true) {
      return fail(prep.reason ?? "blocked", prep.terminate, prep.blockDetails);
    }
    if (prep && "updatedArgs" in prep && prep.updatedArgs !== undefined) {
      // A hook may rewrite the arguments but not move the call: the target was settled above.
      args = callEnv !== undefined ? withoutTarget(prep.updatedArgs) : prep.updatedArgs;
    }
  }

  if (!tool) {
    const reason = step.describeUnknownTool?.(call.name) ?? `unknown tool: ${call.name}`;
    return fail(reason);
  }

  // Phase 1 — resolve to a plan (a throw becomes an error result).
  let plan: ToolPlan;
  try {
    plan = await tool.resolve(args, {
      turnId: step.input.turnId,
      toolCallId: call.id,
      invocationId: invocationIdOf(step, call),
      signal: step.input.signal,
      environment: callEnv?.environment ?? step.input.environment,
      ...(callEnv !== undefined ? { environmentName: callEnv.name } : {}),
      ...(step.input.hostContext !== undefined ? { context: step.input.hostContext } : {}),
    });
  } catch (error) {
    if (isToolSuspendSignal(error)) {
      return fail("suspend() is only available during tool execution (plan.run), not resolve().");
    }
    if (error instanceof z.ZodError) {
      return fail(`Invalid arguments for ${call.name}: ${describeIssues(error.issues, "arguments").join("; ")}`);
    }
    return fail(messageOf(error));
  }
  if (callEnv !== undefined) plan = withEnvironmentAccesses(plan, callEnv.identity);

  const ctx: ResolvedToolExecutionHookContext = {
    turnId: step.input.turnId, stepNumber: step.stepNumber, address: step.input.address,
    signal: step.input.signal, model: step.input.model, toolCall: call, tool, args, plan,
    ...(callEnv !== undefined ? { environment: callEnv } : {}),
    onReview: (phase) => {
      void step.input.dispatchEvent?.({ type: `tool.review.${phase}`, toolCallId: call.id, toolName: call.name });
    },
  };
  const review = step.input.hooks?.reviewToolCall;
  const deny = async (reason: string, terminate = false, details: unknown = permissionDenialDetails("blocked-by-permissions")): Promise<PreparedCall> => {
    const response = await review?.({ ...ctx, phase: "denied", reason });
    const text = response?.additionalContext ? reason + "\n" + response.additionalContext : reason;
    return { kind: "result", call, result: errorResult(text, terminate || response?.terminate, details) };
  };
  const environmentIdentity = tool.environmentScoped
    ? callEnv?.identity ?? step.input.environments?.reachable.get(step.input.environments.home)?.identity ?? defaultEnvironmentIdentity(step.input.environment)
    : undefined;
  if (entry?.kind === "approval" && (entry.toolName !== call.name || entry.approvalRule !== plan.approvalRule)) {
    return deny("Tool or approval rule changed after approval. Request approval again.");
  }
  if (snapshot && (
    !isDeepStrictEqual(args, snapshot.args) || snapshot.approvalRule !== plan.approvalRule ||
    snapshot.mcpContract !== mcpContractOf(ctx) ||
    snapshot.environment !== callEnv?.name || snapshot.environmentIdentity !== environmentIdentity
  )) {
    return deny("Tool input changed after approval. Request approval again.");
  }
  const pre: ToolReviewResult | undefined = snapshot ? { additionalContext: snapshot.additionalContext, permission: snapshot.permission }
    : rewrite?.review ?? await review?.({ ...ctx, phase: "before" });
  if (pre?.block) return deny(pre.reason ?? "Blocked by a PreToolUse hook.", pre.terminate);
  if (!rewrite && pre?.updatedInput) {
    // A legacy or nested approval without a review snapshot cannot authorize a new input.
    if (step.input.answers?.[call.id] && !isDeepStrictEqual(args, pre.updatedInput)) {
      return deny("A hook changed the input after approval. Request approval again.");
    }
    return prepareCall(step, call, { review: pre, phase: "before" });
  }
  const recordReview = (permission?: "allow" | "ask"): Extract<ReviewedToolInput, { kind: "reviewed" }> => ({
    kind: "reviewed", toolCallId: call.id, toolName: call.name, args: structuredClone(args), approvalRule: plan.approvalRule, environmentIdentity,
    mcpContract: mcpContractOf(ctx), environment: callEnv?.name, additionalContext: pre?.additionalContext, permission,
  });
  let reviewed = pre ? recordReview(pre.permission) : undefined;
  const decision = await step.input.hooks?.authorizeToolExecution?.({ ...ctx, permissionDecision: pre?.permission });
  if (decision?.interrupt) {
    const request = snapshot || rewrite?.phase === "request" ? undefined : await review?.({ ...ctx, phase: "request" });
    if (request?.block) return deny(request.reason ?? "Blocked by a PermissionRequest hook.", request.terminate);
    const granted = request?.permission === "allow" && decision.interrupt.policyName === "fallback-ask";
    if (granted && request.updatedInput) {
      return prepareCall(step, call, { review: { ...request, additionalContext: pre?.additionalContext }, phase: "request" });
    }
    if (!granted) {
      reviewed ??= recordReview();
      return { kind: "interrupt", call, pending: { ...decision.interrupt, reviewed: [reviewed] } };
    }
    reviewed = recordReview("allow");
  }
  if (decision?.syntheticResult) return { kind: "result", call, result: decision.syntheticResult };
  if (decision?.block) return deny(decision.reason ?? "denied", false, decision.blockDetails);
  return { kind: "run", call, tool, plan, args, resumed, reviewed, ...(callEnv !== undefined ? { callEnv } : {}) };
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
  const frame = step.input.environments;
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
  if (step.input.signal.aborted) return { kind: "result", result: errorResult("Tool execution cancelled.") };
  // Only announce approval when the batch actually goes ahead.
  await step.input.hooks?.reviewToolCall?.({
    phase: "allowed", turnId: step.input.turnId, stepNumber: step.stepNumber, address: step.input.address,
    signal: step.input.signal, model: step.input.model, toolCall: call, tool, args, plan, environment: callEnv,
  });
  if (step.input.signal.aborted) return { kind: "result", result: errorResult("Tool execution cancelled.") };
  const logger = step.input.logger ?? noopLogger;
  logger.log("debug", "tool invoke", logDataPolicy.dontLogToolData
    ? { tool: call.name, toolCallId: call.id }
    : { tool: call.name, toolCallId: call.id, args });

  const environment = callEnv?.environment ?? step.input.environment;
  const execution = new ToolExecution({
    parent: step.input.signal, id: call.id, environment, background: step.input.background, nested: step.nested,
    advertise: executionId => {
      step.input.dispatchEvent?.({ type: "tool.detachable", toolCallId: call.id, toolName: call.name, executionId });
    },
    update: update => {
      step.input.dispatchEvent?.({ type: "tool.progress", toolCallId: call.id, toolName: call.name, args, update });
    },
  });
  let result: ToolResult;
  try {
    result = await execution.run(call.name, () => {
      step.onToolCall?.();
      return plan.run({
        turnId: step.input.turnId,
        toolCallId: call.id,
        invocationId: invocationIdOf(step, call),
        signal: execution.signal,
        environment,
        ...(callEnv !== undefined ? { environmentName: callEnv.name } : {}),
        ...(step.input.address !== undefined ? { address: step.input.address } : {}),
        background: step.input.background,
        dispatch: createNestedDispatcher({ ...step, input: { ...step.input, signal: execution.signal } }, call, execution),
        responder: step.input.responder,
        ...(step.input.hostContext !== undefined ? { context: step.input.hostContext } : {}),
        output: execution.output,
        runTask: execution.runTask,
        ...(step.nested === true ? { nested: true } : {}),
        suspend: (request: ToolInputRequest, state?: unknown): never => {
          if (!execution.attached) throw new Error("Only an attached call can suspend the turn.");
          throw new ToolSuspendSignal(request, snapshotSuspendState(call.name, state));
        },
        resumed,
      });
    });
  } catch (error) {
    if (isToolInterruptionSignal(error)) return { kind: "suspension", state: error.state };
    if (isToolSuspendSignal(error)) {
      return {
        kind: "input",
        pending: {
          kind: "input", toolCallId: call.id, toolName: call.name, request: error.request, state: error.state,
          ...(resumed || step.input.answers?.[call.id] ? { requestId: newInterruptionId() } : {}),
          ...(step.input.answers?.[call.id] && run.reviewed ? { reviewed: run.reviewed } : {}),
        },
      };
    }
    result = errorResult(messageOf(error));
  }

  // ④ finalizeToolResult — output guardrail / redact.
  if (step.input.hooks?.finalizeToolResult) {
    const finalized = await step.input.hooks.finalizeToolResult({
      turnId: step.input.turnId,
      stepNumber: step.stepNumber,
      address: step.input.address,
      signal: step.input.signal,
      model: step.input.model,
      toolCall: call,
      tool,
      args,
      plan,
      result,
      ...(callEnv !== undefined ? { environment: callEnv } : {}),
    });
    if (finalized) result = finalized;
  }
  // A nested call answers a program, which can hold the whole text and prints what it wants.
  if (step.nested !== true) result = await limitToolResult(result, environment);

  if (run.reviewed?.additionalContext) {
    result = { ...result, content: [...result.content, { type: "text", text: run.reviewed.additionalContext }] };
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
function createNestedDispatcher(step: ToolCallStepContext, parent: ToolCall, owner: ToolExecution): NestedToolDispatcher {
  // A nested call is never a resume: `step.resume` belongs to the interrupted batch, not to
  // calls made from inside it.
  const nestedStep: ToolCallStepContext = {
    ...step, resume: undefined, nested: true,
    input: {
      ...step.input,
      dispatchEvent: event => {
        if (event.type !== "tool.progress") return step.input.dispatchEvent?.(event);
        if (owner.attached) return step.input.dispatchEvent?.({ ...event, parentToolCallId: parent.id });
      },
    },
  };
  const scheduler = new ToolScheduler<CallOutcome>();
  let sequence = 0;
  return {
    schemas: [...step.tools.values()].map((tool) => tool.schema),
    async call(name, args, options) {
      sequence = Math.max(sequence + 1, options?.sequence ?? 0);
      const call: ToolCall = {
        type: "toolCall",
        id: `${parent.id}:code:${String(sequence)}`,
        name,
        arguments: (args ?? {}) as JsonObject,
      };
      if (step.input.signal.aborted) return errorResult(`nested call to ${name} not dispatched: the run was aborted`);
      // An answer the caller obtained for this very call (it paused, the user answered, the
      // program re-ran): file it where a resumed batch's answers live, so the authorize hook
      // records and applies it like any other.
      const snapshot = options?.pendingApproval;
      if (snapshot && (snapshot.toolCallId !== call.id || snapshot.toolName !== name)) {
        return errorResult("Nested tool call changed after approval. Request approval again.");
      }
      if (options?.approval !== undefined && step.input.answers !== undefined) step.input.answers[call.id] = options.approval;
      let prepared = await prepareCall(snapshot
        ? { ...nestedStep, resume: { pending: [snapshot], inputAnswers: {} } }
        : nestedStep, call);
      let announced = false;
      const approver = owner.attached ? liveApproverOf(step.input.responder) : undefined;
      if (prepared.kind === "interrupt" && approver !== undefined && step.input.answers !== undefined) {
        // Ask now, as the runner does for a live top-level batch, then authorize again with the
        // answer filed — the same audited path a resumed batch's answers take.
        const pending = prepared.pending;
        const reviewed = pending.reviewed?.find((p) => p.toolCallId === call.id);
        const effectiveArgs = reviewed?.kind === "reviewed" ? reviewed.args : call.arguments;
        step.input.answers[call.id] = await owner.withInput(async () => {
          await step.input.dispatchEvent?.({ type: "tool.call.started", toolCallId: call.id, toolName: name, args: effectiveArgs, parentToolCallId: parent.id, ...(pending.environment !== undefined ? { environment: pending.environment } : {}) });
          announced = true;
          return approver.requestApproval(
            {
              toolCallId: call.id,
              toolName: name,
              approvalRule: pending.approvalRule,
              ...(pending.display !== undefined ? { display: pending.display } : {}),
              ...(pending.environment !== undefined ? { environment: pending.environment } : {}),
            },
            { signal: step.input.signal },
          );
        });
        prepared = await prepareCall({ ...nestedStep, resume: { pending: [pending], inputAnswers: {} } }, call);
      }
      if (prepared.kind === "interrupt" || prepared.kind === "repark") {
        const pending = prepared.pending;
        const result: NestedCallResult = {
          ...errorResult(
            `${name} requires the user's approval, which cannot be requested from inside a nested call. Call the tool directly.`,
          ),
          ...(pending.kind === "approval"
            ? {
                pendingApproval: pending,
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
          step.input.dispatchEvent?.({ type: "tool.result", toolCallId: call.id, toolName: name, result: { content: result.content, isError: true }, isError: true, parentToolCallId: parent.id });
        }
        return result;
      }
      if (!announced) {
        step.input.dispatchEvent?.({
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
      step.input.dispatchEvent?.({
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

/** Call ids are unique within one assistant message, and each step runs the calls of one. */
function invocationIdOf(step: ToolCallStepContext, call: ToolCall): string {
  return `${step.input.turnId}/${step.stepNumber}/${call.id}`;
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

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
