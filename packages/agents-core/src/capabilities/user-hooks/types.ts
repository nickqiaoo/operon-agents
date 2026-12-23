import type { ChatModel } from "../../llm/define-model.ts";
import type { Tool } from "../../tool/types.ts";

export const HOOK_EVENT_TYPES = [
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
  "PermissionResult",
  "PermissionDenied",
  "UserPromptSubmit",
  "Stop",
  "StopFailure",
  "SessionStart",
  "SessionEnd",
  "SubagentStart",
  "SubagentStop",
  "PreCompact",
  "PostCompact",
  "Notification",
  "ConfigChange",
] as const;

export type HookEventType = (typeof HOOK_EVENT_TYPES)[number];

export const DEFAULT_HOOK_TIMEOUT_MS = 30_000;

export interface HookRuntime {
  /** Host-approved destinations. No HTTP request is sent without an exact origin match. */
  readonly httpOrigins?: readonly string[];
  /** Values deliberately exposed to hook headers. Never read arbitrary process.env keys. */
  readonly httpEnv?: Readonly<Record<string, string>>;
  /** Explicitly opt into model calls. The resolver controls which models hooks may use. */
  readonly resolveModel?: (name?: string) => ChatModel | Promise<ChatModel>;
  /** Tools the host trusts the isolated reviewer to use. No tools by default. */
  readonly agentTools?: readonly Tool[];
}

export type HookDef = {
  readonly event: HookEventType;
  readonly matcher?: string;
  readonly async?: boolean;
  readonly once?: boolean;
  readonly if?: string;
  /** What a crash, a timeout or an unreadable reply means. Default: `block`, or `continue` under the
   *  `claude` protocol. */
  readonly onFailure?: "block" | "continue";
  /** Nested Claude settings use exit 2 to veto. Any nonzero exit of a native flat hook does. */
  readonly protocol?: "claude";
  readonly timeout?: number;
  /**
   * In a session with several environments: run only for tool calls in these environments.
   * Absent = every environment. The hook's command itself always runs on the session's root
   * environment (that is where hook scripts live); the call's environment is in its input as
   * `environment`.
   */
  readonly environments?: readonly string[];
} & (
  | { readonly type?: "command"; readonly command: string }
  | { readonly type: "http"; readonly url: string; readonly headers?: Readonly<Record<string, string>>; readonly allowedEnvVars?: readonly string[] }
  | { readonly type: "prompt" | "agent"; readonly prompt: string; readonly model?: string }
);

export type HookInputData = Readonly<Record<string, unknown>>;

export interface HookTriggerArgs {
  readonly matcherValue?: string;
  readonly matchesCondition?: (pattern: string) => boolean;
  /** The environment of the tool call that triggered this, in a multi-environment session. */
  readonly environment?: string;
  readonly inputData?: HookInputData;
  readonly signal?: AbortSignal;
}

export interface HookRunResult {
  readonly block: boolean;
  readonly reason?: string;
  readonly permission?: "allow" | "ask";
  readonly updatedInput?: Record<string, unknown>;
  readonly additionalContext?: string;
  readonly updatedMCPToolOutput?: unknown;
  readonly stop?: boolean;
  readonly systemMessage?: string;
  readonly stdout: string;
  readonly exitCode: number;
}

export type HookBlockResult = { readonly block: true; readonly reason?: string } | undefined;
