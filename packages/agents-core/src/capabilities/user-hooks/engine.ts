import type { Environment } from "../../tool/environment.ts";
import { HookDefConfigSchema } from "./schema.ts";
import { executeHandler } from "./handlers.ts";
import {
  DEFAULT_HOOK_TIMEOUT_MS, HOOK_EVENT_TYPES, type HookBlockResult, type HookDef, type HookEventType,
  type HookRunResult, type HookRuntime, type HookTriggerArgs,
} from "./types.ts";

export class HookEngine {
  // Each dispatch iterates one immutable array, even across awaits. Only later events
  // observe a replacement, including events in the same turn.
  private hooks: readonly HookDef[] = [];
  private sessionHooks: readonly HookDef[];
  private settingsHooks: readonly HookDef[] = [];
  private readonly host: readonly HookDef[];
  private readonly plugins: readonly HookDef[];
  private readonly runtime: HookRuntime;
  private readonly consumed = new Set<string>();
  private environment?: Environment;
  private sessionId?: string;
  private warn?: (message: string) => void;
  private mode?: () => string;
  private notify?: (message: string) => void;

  constructor(
    hooks: readonly HookDef[], runtime: HookRuntime = {},
    layers: { host?: readonly HookDef[]; plugins?: readonly HookDef[] } = {},
  ) {
    this.host = layers.host ?? [];
    this.plugins = layers.plugins ?? [];
    this.sessionHooks = hooks;
    this.runtime = runtime;
    this.refresh();
  }

  /** Replace the session layer without replaying SessionStart or resetting once handlers. */
  updateHooks(hooks: readonly HookDef[]): void {
    this.sessionHooks = hooks.map((hook) => {
      const parsed = HookDefConfigSchema.parse(hook);
      if (!HOOK_EVENT_TYPES.includes(hook.event)) throw new Error(`Unknown hook event: ${hook.event}`);
      if (parsed.matcher && parsed.matcher !== "*") new RegExp(parsed.matcher);
      return { ...parsed, event: hook.event };
    });
    this.refresh();
  }

  /** The settings source has already validated these definitions. */
  updateSettingsHooks(hooks: readonly HookDef[]): void {
    this.settingsHooks = hooks;
    this.refresh();
  }

  private refresh(): void {
    this.hooks = [...this.host, ...this.sessionHooks, ...this.settingsHooks, ...this.plugins];
  }

  attachEnvironment(
    environment: Environment, sessionId?: string, warn?: (message: string) => void,
    mode?: () => string, notify?: (message: string) => void,
  ): void {
    this.environment = environment;
    this.sessionId = sessionId;
    this.warn = warn;
    this.mode = mode;
    this.notify = notify;
    this.consumed.clear();
  }

  private wasConsumed(hook: HookDef): boolean {
    return hook.once === true && this.consumed.has(JSON.stringify(hook));
  }

  has(event: HookEventType): boolean {
    return this.hooks.some((h) => h.event === event && !this.wasConsumed(h));
  }

  async triggerBlock(event: HookEventType, args: HookTriggerArgs = {}): Promise<HookBlockResult> {
    const result = await this.evaluate(event, args);
    return result.block ? { block: true, reason: result.reason } : undefined;
  }

  async trigger(event: HookEventType, args: HookTriggerArgs = {}): Promise<string> {
    return (await this.evaluate(event, args)).stdout;
  }

  /** Denials take priority over asks, and asks over allows. A rewrite never grants permission. */
  async evaluate(event: HookEventType, args: HookTriggerArgs = {}): Promise<HookRunResult> {
    let merged: HookRunResult = { block: false, stdout: "", exitCode: 0 };
    for (const hook of this.matching(event, args)) {
      const execution = this.runHook(hook, args);
      if (hook.async) continue;
      const result = await execution;
      if (!result) continue;
      if (result.block || result.stop) return result;
      merged = {
        ...merged, ...result,
        permission: merged.permission === "ask" ? "ask" : result.permission ?? merged.permission,
        stdout: [merged.stdout, result.stdout].filter(Boolean).join("\n"),
        additionalContext: [merged.additionalContext, result.additionalContext].filter(Boolean).join("\n") || undefined,
      };
    }
    return merged;
  }

  fireAndForgetTrigger(event: HookEventType, args: HookTriggerArgs = {}): void {
    for (const hook of this.matching(event, args)) void this.runHook(hook, args);
  }

  private *matching(event: HookEventType, args: HookTriggerArgs): Generator<HookDef> {
    const seen = new Set<string>();
    for (const hook of this.hooks) {
      if (hook.event !== event || this.wasConsumed(hook)) continue;
      if (hook.environments && args.environment !== undefined && !hook.environments.includes(args.environment)) continue;
      if (hook.if) {
        try {
          if (!args.matchesCondition?.(hook.if)) continue;
        } catch {
          this.warn?.(`Invalid ${event} condition`);
          continue;
        }
      }
      if (hook.matcher && hook.matcher !== "*" && args.matcherValue === undefined && hook.protocol !== "claude") continue;
      if (hook.matcher && hook.matcher !== "*" && args.matcherValue !== undefined) {
        const value = event === "Notification" && hook.protocol !== "claude"
          ? String(args.inputData?.message) : args.matcherValue;
        try {
          const exact = hook.protocol === "claude" && /^[\w|-]+$/.test(hook.matcher);
          if (exact ? !hook.matcher.split("|").includes(value) : !new RegExp(hook.matcher).test(value)) continue;
        } catch {
          this.warn?.(`Invalid ${event} matcher`);
          continue;
        }
      }
      const { matcher, environments, ...handler } = hook;
      const key = JSON.stringify(handler);
      if (seen.has(key)) continue;
      seen.add(key);
      if (hook.once) this.consumed.add(JSON.stringify(hook));
      yield hook;
    }
  }

  private async runHook(hook: HookDef, args: HookTriggerArgs): Promise<HookRunResult | undefined> {
    try {
      if (!this.environment) throw new Error("No hook environment");
      const input = args.inputData?.tool_input;
      const fileTool = hook.protocol === "claude" && ["Read", "Write", "Edit"].includes(String(args.inputData?.tool_name));
      const stdin = JSON.stringify({
        session_id: this.sessionId, cwd: this.environment.getcwd(), permission_mode: this.mode?.(),
        ...args.inputData, hook_event_name: hook.event,
        ...(fileTool && object(input) && typeof input.path === "string" ? { tool_input: { ...input, file_path: input.path } } : {}),
      });
      const { stdout, stderr, exitCode } = await executeHandler(
        hook, this.runtime, this.environment, stdin, hook.timeout ?? DEFAULT_HOOK_TIMEOUT_MS, args.signal,
      );
      if (exitCode !== 0 && exitCode !== 2 && !blocksOnFailure(hook)) {
        this.warn?.(`${hook.event} hook exited ${exitCode}`);
        return undefined;
      }
      const result = interpret(hook.event, stdout, stderr, exitCode);
      if (result.systemMessage && hook.event !== "Notification" && hook.event !== "ConfigChange") this.notify?.(result.systemMessage);
      if (fileTool && result.updatedInput && "file_path" in result.updatedInput) {
        const { file_path, ...rest } = result.updatedInput;
        return { ...result, updatedInput: { ...rest, path: file_path } };
      }
      return result;
    } catch (error) {
      const reason = `${hook.event} hook failed: ${error instanceof Error ? error.message : String(error)}`;
      if (!args.signal?.aborted) this.warn?.(reason);
      if (blocksOnFailure(hook)) return { block: true, reason, exitCode: -1, stdout: "" };
      return undefined;
    }
  }
}

/**
 * A hook that could not do its job, however it failed: a nonzero exit, a timeout, no connection, a
 * reply that makes no sense. A native hook is a guard, so what it did not clear does not pass. The
 * nested format promises the opposite. `onFailure` decides either way.
 */
function blocksOnFailure(hook: HookDef): boolean {
  return (hook.onFailure ?? (hook.protocol === "claude" ? "continue" : "block")) === "block";
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function interpret(event: HookEventType, stdout: string, stderr: string, exitCode: number): HookRunResult {
  if (exitCode !== 0) {
    return { block: true, reason: stderr.trim() || stdout.trim() || `hook exited ${exitCode}`, stdout: "", exitCode };
  }
  let json: unknown;
  if (stdout.trimStart().startsWith("{")) {
    try { json = JSON.parse(stdout); } catch { /* plain output */ }
  }
  if (!object(json)) {
    return {
      block: false, stdout, exitCode,
      ...(["SessionStart", "UserPromptSubmit", "SubagentStart"].includes(event) && stdout.trim() ? { additionalContext: stdout.trim() } : {}),
    };
  }
  if (event === "ConfigChange") {
    return { block: json.decision === "block" || json.block === true, stdout, exitCode,
      reason: typeof json.reason === "string" ? json.reason : undefined };
  }
  const specific = object(json.hookSpecificOutput) ? json.hookSpecificOutput : {};
  if (json.hookSpecificOutput !== undefined && specific.hookEventName !== event) throw new Error("Mismatched hookEventName");
  const request = event === "PermissionRequest" && object(specific.decision) ? specific.decision : {};
  const permission = event === "PreToolUse" ? specific.permissionDecision : request.behavior;
  const updatedInput = event === "PreToolUse" ? specific.updatedInput : request.updatedInput;
  if (updatedInput !== undefined && !object(updatedInput)) throw new Error("Invalid updatedInput");
  const block = permission === "deny" || json.block === true || json.action === "block" || json.decision === "block";
  const reason = [specific.permissionDecisionReason, request.message, json.reason, json.stopReason].find((s): s is string => typeof s === "string");
  return {
    block, reason, stdout, exitCode, stop: json.continue === false || request.interrupt === true,
    ...(typeof json.systemMessage === "string" ? { systemMessage: json.systemMessage } : {}),
    ...(permission === "ask" ? { permission: "ask" } : permission === "allow" || json.decision === "approve" ? { permission: "allow" } : {}),
    ...(object(updatedInput) ? { updatedInput } : {}),
    ...(typeof specific.additionalContext === "string" ? { additionalContext: specific.additionalContext } : {}),
    ...(specific.updatedMCPToolOutput !== undefined ? { updatedMCPToolOutput: specific.updatedMCPToolOutput } : {}),
  };
}
