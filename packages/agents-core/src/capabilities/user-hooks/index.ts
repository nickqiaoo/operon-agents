import type { AgentEvent } from "../../events/index.ts";
import { matchPermissionRule } from "../../permission/matches-rule.ts";
import type { ToolExecutionHookContext } from "../../conversation/types.ts";
import { isMcpToolName } from "../../tool/mcp-naming.ts";
import type { Capability } from "../capability.ts";
import { BoundaryInjector, type InjectionContext, type InjectionResult } from "../injection.ts";
import { HookEngine } from "./engine.ts";
import type { HookDef, HookRuntime, HookTriggerArgs } from "./types.ts";
import type { ToolPlan } from "../../tool/types.ts";

export { HookEngine } from "./engine.ts";
export type { HookDef, HookEventType, HookRuntime } from "./types.ts";
export { HOOK_EVENT_TYPES } from "./types.ts";

function toolEvent(ctx: ToolExecutionHookContext & { readonly plan?: ToolPlan }, data: Record<string, unknown>): HookTriggerArgs {
  const env = ctx.environment;
  return {
    matcherValue: ctx.toolCall.name, environment: env?.name, signal: ctx.signal,
    matchesCondition: (pattern) => matchPermissionRule({
      rule: { pattern, decision: "allow", scope: "session-runtime" },
      toolName: ctx.toolCall.name, execution: ctx.plan ?? {},
    }) !== undefined,
    inputData: {
      tool_name: ctx.toolCall.name, tool_input: ctx.args, tool_use_id: ctx.toolCall.id,
      ...(env ? { environment: env.name, environment_cwd: env.environment.getcwd() } : {}),
      ...data,
    },
  };
}

class SessionStartInjector extends BoundaryInjector {
  readonly id = "user_hooks_session_start";
  output?: string;

  protected getInjection(ctx: InjectionContext): InjectionResult | null {
    if (this.restoreInjectedAt(ctx, ["session_start"])) return null;
    return this.output?.trim() ? { text: this.output, variant: "session_start" } : null;
  }
}

export function userHooksCapability(
  hooks: readonly HookDef[], runtime?: HookRuntime,
  layers: {
    host?: readonly HookDef[];
    plugins?: readonly HookDef[];
    connectSettings?: (engine: HookEngine) => () => void;
  } = {},
): Capability {
  const engine = new HookEngine(hooks, runtime, layers);
  const injector = new SessionStartInjector();
  let disconnectSettings: (() => void) | undefined;
  let unsubscribe: (() => void) | undefined;

  return {
    name: "user-hooks",
    injectors: [injector],
    gates: {
      async compaction(ctx) {
        if (!engine.has("PreCompact")) return undefined;
        const result = await engine.evaluate("PreCompact", {
          matcherValue: ctx.reason, signal: ctx.signal,
          inputData: { trigger: ctx.reason, custom_instructions: ctx.customInstruction },
        });
        return result.block || result.stop ? { cancel: true } : undefined;
      },
    },
    hooks: {
      async beforeInput(ctx) {
        if (ctx.source === "subagent") {
          if (!engine.has("SubagentStart")) return undefined;
          const result = await engine.evaluate("SubagentStart", {
            matcherValue: ctx.agent, signal: ctx.signal,
            inputData: { agent: ctx.agent, address: ctx.address, agent_type: ctx.agent, agent_id: ctx.address.split("/").at(-1) },
          });
          return result.additionalContext ? { additionalContext: result.additionalContext } : undefined;
        }
        if (!engine.has("UserPromptSubmit") || (ctx.origin && !["user", "user_follow_up"].includes(ctx.origin.kind))) return;
        const users = ctx.input.filter((m) => m.role === "user");
        if (!users.length) return;
        const prompt = users.flatMap((m) => typeof m.content === "string" ? [m.content] : m.content.map((c) => c.type === "text" ? c.text : "")).join("\n");
        const result = await engine.evaluate("UserPromptSubmit", { inputData: { prompt }, signal: ctx.signal });
        if (result.block || result.stop) return { handled: { output: result.reason ?? "Blocked by a UserPromptSubmit hook." } };
        return result.additionalContext ? { additionalContext: result.additionalContext } : undefined;
      },

      async reviewToolCall(ctx) {
        const data = { approval_rule: ctx.plan?.approvalRule };
        if (ctx.phase === "allowed" || ctx.phase === "denied") {
          const denied = ctx.phase === "denied";
          const args = toolEvent(ctx, { ...data, decision: denied ? "deny" : "allow", reason: ctx.reason });
          if (engine.has("PermissionResult")) engine.fireAndForgetTrigger("PermissionResult", args);
          if (denied && engine.has("PermissionDenied")) engine.fireAndForgetTrigger("PermissionDenied", args);
          if (!denied) return undefined;
        }
        if (ctx.phase === "failed" || ctx.phase === "denied") {
          if (!engine.has("PostToolUseFailure")) return undefined;
          const result = await engine.evaluate("PostToolUseFailure", toolEvent(ctx, { is_error: true, error: ctx.reason }));
          return { additionalContext: result.additionalContext, terminate: result.stop };
        }
        const event = ctx.phase === "before" ? "PreToolUse" : "PermissionRequest";
        if (!engine.has(event) && !(ctx.phase === "request" && engine.has("Notification"))) return undefined;
        const result = await engine.evaluate(event, toolEvent(ctx, data));
        if (ctx.phase === "request" && !result.block && !result.stop && result.permission !== "allow") {
          engine.fireAndForgetTrigger("Notification", {
            matcherValue: "permission_prompt",
            inputData: { notification_type: "permission_prompt", message: `Permission requested for ${ctx.toolCall.name}` },
          });
        }
        return {
          block: result.block || result.stop, terminate: result.stop, reason: result.reason,
          permission: result.permission, updatedInput: result.updatedInput, additionalContext: result.additionalContext,
        };
      },

      async finalizeToolResult(ctx) {
        const failed = ctx.result.isError === true;
        const event = failed ? "PostToolUseFailure" : "PostToolUse";
        if (!engine.has(event)) return undefined;
        const result = await engine.evaluate(event, toolEvent(ctx, {
          tool_response: ctx.result, is_error: failed,
          ...(failed ? { error: ctx.result.content.map((c) => c.type === "text" ? c.text : "").join("\n") } : {}),
        }));
        let output = ctx.result;
        const replacement = result.updatedMCPToolOutput;
        if (!failed && replacement !== undefined && isMcpToolName(ctx.toolCall.name)) {
          const text = typeof replacement === "string" ? replacement : JSON.stringify(replacement);
          output = { ...output, structured: replacement, content: [{ type: "text", text }] };
        }
        const feedback = result.block ? result.reason ?? "Blocked by a PostToolUse hook." : result.additionalContext;
        if (feedback) output = { ...output, content: [...output.content, { type: "text", text: feedback }] };
        if (result.stop) output = { ...output, stopTurn: true };
        return output;
      },

      async shouldContinueAfterStop(ctx) {
        const child = ctx.isRootAgent === false;
        const event = child ? "SubagentStop" : "Stop";
        if (ctx.stopReason !== "end_turn" || !engine.has(event)) return undefined;
        const result = await engine.evaluate(event, {
          matcherValue: child ? ctx.agent : undefined,
          inputData: {
            stop_reason: ctx.stopReason, stop_hook_active: ctx.continuationActive ?? false,
            last_assistant_message: ctx.lastAssistantMessage,
            ...(child ? { agent: ctx.agent, address: ctx.address, agent_id: ctx.address?.split("/").at(-1), agent_type: ctx.agent } : {}),
          },
          signal: ctx.signal,
        });
        if (result.block && !result.stop && !ctx.continuationActive) {
          return { continue: true, reason: result.reason };
        }
        return undefined;
      },
    },
    service: engine,
    openSession: async (ctx) => {
      engine.attachEnvironment(
        ctx.environment, ctx.sessionId, (message) => ctx.logger?.log("warn", message), ctx.permissionMode,
        (message) => { void ctx.events.emit({ type: "warning", sessionId: ctx.sessionId, address: "main", message }); },
      );
      disconnectSettings = layers.connectSettings?.(engine);
      if (engine.has("SessionStart")) {
        const source = ctx.resumed ? "resume" : "startup";
        const result = await engine.evaluate("SessionStart", { matcherValue: source, inputData: { source }, signal: ctx.signal });
        injector.output = result.additionalContext;
      }
      unsubscribe = ctx.events.subscribe((event) => observe(engine, event));
    },
    closeSession: async () => {
      disconnectSettings?.();
      disconnectSettings = undefined;
      unsubscribe?.();
      unsubscribe = undefined;
      if (engine.has("SessionEnd")) await engine.evaluate("SessionEnd", { matcherValue: "other", inputData: { reason: "other" } });
    },
  };
}

function observe(engine: HookEngine, event: AgentEvent): void {
  switch (event.type) {
    case "turn.ended":
      if (event.reason === "failed" && !event.address.includes("/")) {
        const message = event.error ?? "";
        const error = /rate.?limit|429/i.test(message) ? "rate_limit"
          : /auth|401/i.test(message) ? "authentication_failed"
          : /context.*(long|overflow|limit)/i.test(message) ? "context_window_exceeded" : "unknown";
        engine.fireAndForgetTrigger("StopFailure", { matcherValue: error, inputData: { error, error_details: message } });
      }
      break;
    case "compaction.completed":
      engine.fireAndForgetTrigger("PostCompact", {
        matcherValue: event.trigger,
        inputData: { trigger: event.trigger, compact_summary: event.summary, tokens_before: event.tokensBefore, tokens_after: event.tokensAfter, compacted_count: event.compactedCount },
      });
      break;
    case "warning":
    case "error":
      engine.fireAndForgetTrigger("Notification", {
        matcherValue: event.type, inputData: { level: event.type, notification_type: event.type, message: event.message },
      });
      break;
  }
}
