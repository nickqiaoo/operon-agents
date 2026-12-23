import type { PermissionRuleConfig } from "./rule-schema.ts";
import type { PromptOrigin } from "../store/origin.ts";
import type { ResolvedToolExecutionHookContext } from "../conversation/types.ts";
import type { Message, Usage } from "../protocol/index.ts";
import type { Tool } from "../tool/types.ts";
import type { QuestionResponder } from "../tool/questions.ts";

// The question contract lives at tool altitude (tool/questions.ts) so ToolRunContext
// can carry it; re-exported here because responder implementers import it from permission/.
export type {
  QuestionOption,
  QuestionItem,
  QuestionRequest,
  QuestionAnswerValue,
  QuestionAnswers,
  QuestionAnswerMethod,
  QuestionResponse,
  QuestionResult,
  QuestionResponder,
} from "../tool/questions.ts";

export type PermissionRule = Readonly<PermissionRuleConfig>;
export type PermissionRuleDecision = PermissionRule["decision"];
export type PermissionRuleScope = PermissionRule["scope"];

// `auto` is the model-judged tier: the static chain runs first (deny/approve short-circuit),
// and any residual `ask` is handed to an injected `AutoApprover` instead of prompting a human.
export type PermissionMode = "manual" | "workspace" | "yolo" | "auto";

export interface ApprovalRequest {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly approvalRule: string;
  readonly display?: unknown;
  /** The environment the call would run in — present only in a multi-environment session. */
  readonly environment?: string;
}

export interface ApprovalResponse {
  readonly decision: "approved" | "rejected" | "cancelled";
  readonly scope?: "session";
  readonly feedback?: string;
}

export interface ApprovalRequestOptions {
  readonly signal?: AbortSignal;
}

export interface Responder extends QuestionResponder {
  requestApproval(request: ApprovalRequest, options?: ApprovalRequestOptions): Promise<ApprovalResponse>;
  /**
   * Whether this responder answers approvals live (inline) right now. When it returns `false`,
   * the run does not consult `requestApproval` and instead interrupts durably — persisting a
   * interruption state and handing control back to the caller to resume later (possibly cross-process).
   * Absent ⇒ treated as `true` (live), preserving the live-answer default. Note this gates only
   * approvals (not questions): returning `true` means it will *answer* the approval inline, not
   * that it will approve it.
   */
  isLiveApprover?(): boolean;
}

export type PermissionPolicyContext = ResolvedToolExecutionHookContext;

export type PermissionDecisionReason = Readonly<Record<string, string | number | boolean | null>>;

export type PermissionPolicyResult =
  | { readonly kind: "approve"; readonly reason?: PermissionDecisionReason }
  | { readonly kind: "deny"; readonly reason?: PermissionDecisionReason; readonly message?: string }
  | {
      readonly kind: "ask";
      readonly reason?: PermissionDecisionReason;
      readonly resolveApproval?: (response: ApprovalResponse) => PermissionPolicyResult | undefined;
      // In `auto` mode, whether the model judge may clear this ask (default true). Set false
      // for asks that must always reach a human — e.g. an explicit user "ask me for X" rule.
      readonly classifierApprovable?: boolean;
    };

export interface PermissionPolicy {
  readonly name: string;
  evaluate(
    context: PermissionPolicyContext,
  ): PermissionPolicyResult | undefined | Promise<PermissionPolicyResult | undefined>;
}

/** One classifier response, including retries. Some providers omit token counts. */
export interface AutoApprovalUsage {
  readonly model: string;
  readonly stage: "fast" | "thinking" | "decision";
  readonly requestId?: string;
  readonly responseId?: string;
  readonly usage?: Usage;
}

/** Input handed to the `auto`-mode judge for a single would-prompt action. */
export interface AutoApprovalInput {
  /** Per-session classifier rules (see `ClassifierRules`): each section replaces the built-in one, `"$defaults"` splices it in. */
  readonly autoApproval?: {
    readonly allow?: readonly string[];
    readonly softDeny?: readonly string[];
    readonly hardDeny?: readonly string[];
    /** @deprecated read as `softDeny`. */
    readonly deny?: readonly string[];
    readonly environment?: readonly string[];
    readonly twoStageMode?: "both" | "fast" | "thinking";
  };
  /** The action under review (tool name / args / tool / model / signal). */
  readonly ctx: ResolvedToolExecutionHookContext;
  /** Conversation so far. The judge sanitises this (user text + tool calls only). */
  readonly transcript: readonly Message[];
  /** When supplied, only known human origins can establish user intent. */
  readonly originOf?: (message: Message) => PromptOrigin | undefined;
  /** Charges the calling frame only, never a shared model or permission manager. */
  readonly onUsage?: (entry: AutoApprovalUsage) => void;
  /** The approval-rule subject the static chain produced for this action. */
  readonly approvalRule: string;
  /** Tool registry, so the judge can project prior tool calls in the transcript faithfully. */
  readonly tools?: readonly Tool[];
  /**
   * The calling frame's environments, in a multi-environment session: which machine each call
   * runs on matters to the judge (`rm -rf build` on a throwaway sandbox is not the same action as
   * on a workstation). The action's own environment is `ctx.environment`.
   */
  readonly environments?: AutoApprovalEnvironments;
}

export interface AutoApprovalEnvironments {
  /** Where a call without a `target` runs: the calling frame's home environment. */
  readonly home: string;
  readonly entries: readonly { readonly name: string; readonly description?: string }[];
}

export interface AutoApprovalVerdict {
  /**
   * `allow` proceeds without a human. `block` is a judgment that the action is dangerous: the call
   * is refused and the reason goes back to the model, which can take another route (the manager
   * asks a human only once too many calls have been blocked). `escalate` means the judge could not
   * decide — unavailable, unparseable, not confident — and falls back to the normal approval prompt.
   */
  readonly decision: "allow" | "block" | "escalate";
  readonly reason?: string;
  /** With `block`: the BLOCK rule that matched, when the judge names one. */
  readonly category?: string;
}

/**
 * The `auto`-mode judge. Consulted by the PermissionManager only for actions the static
 * policy chain would otherwise prompt on (and that are `classifierApprovable`). Implementations
 * must be fail-closed — return `block` or `escalate` on any uncertainty rather than `allow`.
 */
export interface AutoApprover {
  classify(input: AutoApprovalInput): Promise<AutoApprovalVerdict>;
}
