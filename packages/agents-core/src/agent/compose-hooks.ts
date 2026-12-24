import { grantSubject } from "../permission/environment-scope.ts";
import type { AutoApprovalInput } from "../permission/types.ts";
import { hostDenial } from "../permission/manager.ts";
import type {
  AfterModelResponseHook,
  AuthorizeToolExecutionResult,
  BeforeModelRequestResult,
  BeforeRunHook,
  BeforeStepResult,
  FinalizeToolResultHook,
  LoopHooks,
  PrepareToolExecutionResult,
} from "../conversation/types.ts";
import type { Tool, ToolResult } from "../tool/types.ts";
import type { LlmRequest } from "../llm/model.ts";
import type { CapabilityProviderHooks, ProviderHeaders, ProviderHookContext } from "../capabilities/capability.ts";
import type { ConversationContext } from "../conversation/context.ts";
import type { Agent } from "./agent.ts";
import { toolInputGuardrailHook, toolOutputGuardrailHook } from "./guardrail.ts";
import { buildFrameEnvironments, createRunContext } from "./run-support.ts";
import type { RunState } from "./runner.ts";
import { withToolCallRecoveryContext } from "./recovery.ts";
import { permissionDenialDetails } from "../permission/denial.ts";

/**
 * The loop hooks for one turn of `active` under a frame: capability hook parts
 * (compaction beforeStep/afterStep …) → permission authorizer (single) → tool guardrails.
 * Only TYPES are imported from `runner.ts`.
 */
export function buildRunHooks<TContext>(
  active: Agent<TContext>,
  state: RunState<TContext>,
  context: ConversationContext,
  tools: readonly Tool[] | (() => readonly Tool[]),
  onReviewUsage?: AutoApprovalInput["onUsage"],
): LoopHooks {
  const ctx = createRunContext(state);
  const parts: Array<Partial<LoopHooks> | undefined> = [...state.run.capabilities.loopHookParts];
  const providerHooks = state.run.capabilities.providerHooks;
  if (providerHooks.length > 0) {
    parts.push({
      beforeModelRequest: async ({ request, turnId, stepNumber, address }) => ({
        request: withProviderHooks(request, providerHooks, { turnId, stepNumber, ...(address !== undefined ? { address } : {}) }),
      }),
    });
  }
  parts.push({ authorizeToolExecution: buildAuthorizer(state, context, tools, onReviewUsage) });
  if (active.guardrails.toolInput && active.guardrails.toolInput.length > 0) {
    parts.push({ prepareToolExecution: toolInputGuardrailHook(active, ctx, active.guardrails.toolInput) });
  }
  if (active.guardrails.toolOutput && active.guardrails.toolOutput.length > 0) {
    parts.push({ finalizeToolResult: toolOutputGuardrailHook(active, ctx, active.guardrails.toolOutput) });
  }
  // Last request transform: capability hooks may rewrite the message list, so recovery must
  // inspect their final shape. It is request-only and never journals synthetic history.
  parts.push({
    beforeModelRequest: async ({ request }) => {
      const recovered = await withToolCallRecoveryContext(state, request);
      return recovered === request ? undefined : { request: recovered };
    },
  });
  return composeLoopHooks(parts);
}

/**
 * Fold every capability's provider hooks into the request's `providerOptions` callbacks — the
 * only way to reach them, since the provider layer invokes them from inside its HTTP path. A
 * callback already on the request (set by a `beforeModelRequest` hook) runs FIRST and is kept,
 * so nothing that wrote `providerOptions` directly is silently replaced.
 */
export function withProviderHooks(request: LlmRequest, hooks: readonly CapabilityProviderHooks[], ctx: ProviderHookContext): LlmRequest {
  const options: Record<string, unknown> = { ...request.providerOptions };
  const { headers: headerHook, payload: payloadHook, response: responseHook } = composeProviderHooks(hooks);
  if (headerHook !== undefined) {
    const prior = options.transformHeaders as ((headers: ProviderHeaders) => ProviderHeaders | Promise<ProviderHeaders>) | undefined;
    options.transformHeaders = async (headers: ProviderHeaders): Promise<ProviderHeaders> => {
      const current = prior !== undefined ? await prior(headers) : headers;
      return (await headerHook(current, ctx)) ?? current;
    };
  }
  if (payloadHook !== undefined) {
    const prior = options.onPayload as ((payload: unknown) => unknown) | undefined;
    options.onPayload = async (payload: unknown): Promise<unknown> => {
      const current = prior !== undefined ? await prior(payload) : payload;
      const result = await payloadHook(current, ctx);
      return result !== undefined && result !== null ? result.payload : current;
    };
  }
  if (responseHook !== undefined) {
    const prior = options.onResponse as ((response: { status: number; headers: Record<string, string> }) => unknown) | undefined;
    options.onResponse = async (response: { status: number; headers: Record<string, string> }): Promise<void> => {
      if (prior !== undefined) await prior(response);
      await responseHook(response, ctx);
    };
  }
  return { ...request, providerOptions: options };
}

/** Several sets of provider hooks as one: rewrites chain, and every observer sees the response. */
export function composeProviderHooks(hooks: readonly CapabilityProviderHooks[]): CapabilityProviderHooks {
  const headerHooks = hooks.map((h) => h.headers).filter(isDefined);
  const payloadHooks = hooks.map((h) => h.payload).filter(isDefined);
  const responseHooks = hooks.map((h) => h.response).filter(isDefined);
  return {
    ...(headerHooks.length > 0
      ? {
          headers: async (headers, ctx) => {
            let current = headers;
            for (const hook of headerHooks) current = (await hook(current, ctx)) ?? current;
            return current;
          },
        }
      : {}),
    ...(payloadHooks.length > 0
      ? {
          payload: async (payload, ctx) => {
            let changed: { payload: unknown } | undefined;
            for (const hook of payloadHooks) {
              const result = await hook(changed !== undefined ? changed.payload : payload, ctx);
              if (result !== undefined && result !== null) changed = { payload: result.payload };
            }
            return changed;
          },
        }
      : {}),
    ...(responseHooks.length > 0
      ? {
          response: async (response, ctx) => {
            for (const hook of responseHooks) await hook(response, ctx);
          },
        }
      : {}),
  };
}

function buildAuthorizer<TContext>(
  state: RunState<TContext>,
  context: ConversationContext,
  tools: readonly Tool[] | (() => readonly Tool[]),
  onReviewUsage?: AutoApprovalInput["onUsage"],
): LoopHooks["authorizeToolExecution"] {
  // The `auto`-mode judge needs THIS frame's live transcript + tool registry (the authorize
  // ctx carries neither). Bind them per turn as closure state — the manager is a session
  // singleton shared by concurrent frames, so they must never be stored on it.
  const base = state.run.permission.createAuthorizer({
    address: state.address,
    onUsage: onReviewUsage,
    getTranscript: () => context.messages,
    originOf: (message) => context.originOf(message),
    getTools: typeof tools === "function" ? tools : () => tools,
    getEnvironments: () => {
      const frame = buildFrameEnvironments(state);
      if (frame === undefined || frame.declared.length <= 1) return undefined;
      return {
        home: frame.home,
        entries: [...frame.reachable.values()].map((entry) => ({ name: entry.name, ...(entry.description !== undefined ? { description: entry.description } : {}) })),
      };
    },
  });
  return async (ctx) => {
    // Read at call time, not captured: a nested call (`ToolRunContext.dispatch`) may add an
    // answer while the batch runs.
    const submitted = state.answers?.[ctx.toolCall.id];
    if (submitted) {
      const constraint = state.run.permission.hostConstraint(ctx);
      if (constraint?.decision === "deny") return hostDenial(ctx, constraint);
      // Mandatory approvals are single-use even when the client asks to remember them.
      const answer = constraint ? { ...submitted, scope: undefined } : submitted;
      // Audit record: this is the single chokepoint both live and durable approvals
      // flow through (the responder/resume answer is applied here).
      context.audit({ type: "permission.record_approval", toolCallId: ctx.toolCall.id, toolName: ctx.toolCall.name, decision: answer.decision, feedback: answer.feedback, approvalRule: ctx.plan.approvalRule, scope: answer.scope });
      // That record is this frame's audit trail. A session grant is the SESSION's state, so the
      // session persists it — what a reopen restores from — whichever frame earned it. It is
      // scoped to the environment the call runs in: approving `make` on one machine is not
      // approving it on another.
      const subject = grantSubject(ctx);
      const key = state.run.permission.grantKey(subject, ctx.environment);
      const grants = answer.decision === "approved" && answer.scope === "session" && !state.run.permission.sessionGrants.includes(key);
      const ok = state.run.permission.applyApproval(subject, answer, ctx.environment);
      if (grants) state.run.session.persistPermissionState();
      if (ok) return undefined;
      return {
        block: true,
        reason: answer.feedback ?? `Tool ${ctx.toolCall.name} was ${answer.decision}.`,
        blockDetails: permissionDenialDetails("rejected-by-user"),
      };
    }
    return base(ctx);
  };
}

export function composeLoopHooks(parts: ReadonlyArray<Partial<LoopHooks> | undefined>): LoopHooks {
  const list = parts.filter((h): h is Partial<LoopHooks> => h !== undefined);

  const beforeRuns = list.map((h) => h.beforeRun).filter(isDefined);
  const beforeSteps = list.map((h) => h.beforeStep).filter(isDefined);
  const afterSteps = list.map((h) => h.afterStep).filter(isDefined);
  const beforeModelRequests = list.map((h) => h.beforeModelRequest).filter(isDefined);
  const afterModelResponses = list.map((h) => h.afterModelResponse).filter(isDefined);
  const prepares = list.map((h) => h.prepareToolExecution).filter(isDefined);
  const reviewers = list.map((h) => h.reviewToolCall).filter(isDefined);
  const authorizers = list.map((h) => h.authorizeToolExecution).filter(isDefined);
  const finalizers = list.map((h) => h.finalizeToolResult).filter(isDefined);
  const continuers = list.map((h) => h.shouldContinueAfterStop).filter(isDefined);
  const recoverers = list.map((h) => h.recoverStepError).filter(isDefined);

  const composed: LoopHooks = {};

  if (beforeRuns.length > 0) composed.beforeRun = composeBeforeRun(beforeRuns);

  if (beforeSteps.length > 0) {
    composed.beforeStep = async (ctx) => {
      // `system` chains like the other transform slots: each hook sees the previous rewrite,
      // and only a real change is reported back so the step keeps the agent-resolved default.
      let system = ctx.system;
      let changed = false;
      for (const hook of beforeSteps) {
        const result: BeforeStepResult | undefined = await hook(changed ? { ...ctx, system } : ctx);
        if (result?.block === true) return result;
        if (result?.system !== undefined) {
          system = result.system;
          changed = true;
        }
      }
      return changed ? { system } : undefined;
    };
  }

  if (afterSteps.length > 0) {
    composed.afterStep = async (ctx) => {
      let stopTurn = false;
      for (const hook of afterSteps) {
        const result = await hook(ctx);
        if (result?.stopTurn === true) stopTurn = true;
      }
      return stopTurn ? { stopTurn: true } : undefined;
    };
  }

  if (beforeModelRequests.length > 0) {
    composed.beforeModelRequest = async (ctx) => {
      let request = ctx.request;
      let merged: BeforeModelRequestResult | undefined;
      for (const hook of beforeModelRequests) {
        const result = await hook({ ...ctx, request });
        if (!result) continue;
        if (result.block === true) return result;
        if (result.request !== undefined) {
          request = result.request;
          merged = { ...merged, request };
        }
      }
      return merged;
    };
  }

  if (afterModelResponses.length > 0) {
    composed.afterModelResponse = chainModelResponses(afterModelResponses);
  }

  if (prepares.length > 0) {
    composed.prepareToolExecution = async (ctx) => {
      let merged: PrepareToolExecutionResult | undefined;
      let args = ctx.args;
      for (const hook of prepares) {
        const result = await hook({ ...ctx, args });
        if (!result) continue;
        if (result.syntheticResult || result.block === true) return result;
        if (result.updatedArgs !== undefined) {
          args = result.updatedArgs;
          merged = { ...merged, updatedArgs: args };
        }
      }
      return merged;
    };
  }

  if (reviewers.length > 0) {
    composed.reviewToolCall = async (ctx) => {
      for (const review of reviewers) {
        const result = await review(ctx);
        if (result) return result;
      }
      return undefined;
    };
  }

  if (authorizers.length > 0) {
    composed.authorizeToolExecution = async (ctx) => {
      for (const hook of authorizers) {
        const result: AuthorizeToolExecutionResult | undefined = await hook(ctx);
        if (result) return result;
      }
      return undefined;
    };
  }

  if (finalizers.length > 0) {
    composed.finalizeToolResult = chainFinalizers(finalizers);
  }

  if (continuers.length > 0) {
    composed.shouldContinueAfterStop = async (ctx) => {
      let cont = false;
      for (const hook of continuers) {
        const result = await hook(ctx);
        if (result?.continue === true) cont = true;
      }
      return cont ? { continue: true } : undefined;
    };
  }

  if (recoverers.length > 0) {
    // First claim wins (like `authorizeToolExecution`): the claimant has already acted on the
    // failure (e.g. compacted), so consulting later hooks would recover the same error twice.
    composed.recoverStepError = async (ctx) => {
      for (const hook of recoverers) {
        const result = await hook(ctx);
        if (result?.recovered === true) return result;
      }
      return undefined;
    };
  }

  return composed;
}

/** Rewrites of the input chain; the first hook to answer the prompt itself ends the pass. */
export function composeBeforeRun(hooks: readonly BeforeRunHook[]): BeforeRunHook {
  return async (ctx) => {
    let input = ctx.input;
    let changed = false;
    const additions: string[] = [];
    for (const hook of hooks) {
      const result = await hook({ ...ctx, input });
      if (result?.input !== undefined) {
        input = result.input;
        changed = true;
      }
      if (result?.additionalContext) additions.push(result.additionalContext);
      if (result?.handled !== undefined) return { ...(changed ? { input } : {}), handled: result.handled };
    }
    if (!changed && additions.length === 0) return undefined;
    return { ...(changed ? { input } : {}), ...(additions.length > 0 ? { additionalContext: additions.join("\n") } : {}) };
  };
}

function chainModelResponses(hooks: readonly AfterModelResponseHook[]): AfterModelResponseHook {
  return async (ctx) => {
    let response = ctx.response;
    let changed = false;
    for (const hook of hooks) {
      const next = await hook({ ...ctx, response });
      if (next !== undefined) {
        response = next;
        changed = true;
      }
    }
    return changed ? response : undefined;
  };
}

function chainFinalizers(finalizers: readonly FinalizeToolResultHook[]): FinalizeToolResultHook {
  return async (ctx) => {
    let result: ToolResult = ctx.result;
    for (const hook of finalizers) {
      const next = await hook({ ...ctx, result });
      if (next) result = next;
    }
    return result;
  };
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}
