import { sourceNameOf } from "../tool/identity.ts";
import type { AuthorizeToolExecutionResult, ResolvedToolExecutionHookContext } from "../conversation/types.ts";
import type { Message } from "../protocol/index.ts";
import type { PathClass } from "../tool/policies/path-access.ts";
import type { Tool } from "../tool/types.ts";
import type { GitWorkTreeEnvironment } from "../tool/support/git-worktree.ts";
import type { Logger } from "../logging/index.ts";
import { createPolicies, type PermissionState } from "./policies.ts";
import { PermissionRuleConfigSchema } from "./rule-schema.ts";
import { matchPermissionRule } from "./matches-rule.ts";
import { permissionDenialDetails } from "./denial.ts";
import { DEFAULT_ADDRESS } from "../store/index.ts";
import { grantSubject, ruleAppliesTo, sessionGrantKey } from "./environment-scope.ts";
import type { ToolCallEnvironment } from "../conversation/types.ts";
import type {
  AutoApprovalEnvironments,
  AutoApprovalInput,
  AutoApprovalVerdict,
  AutoApprover,
  PermissionMode,
  PermissionPolicy,
  PermissionPolicyResult,
  PermissionRule,
  Responder,
} from "./types.ts";

/**
 * How many `auto`-mode blocks go back to the model before a person is asked instead. A block is
 * refused with its reason so the agent can take another route; but an agent that keeps hitting
 * blocks — the same thing three times running, or twenty times in all — needs a human to look,
 * so that block becomes an approval prompt and both counts start over. Any call that goes ahead
 * resets the consecutive count. Each agent is counted on its own.
 */
export const AUTO_MODE_DENIAL_LIMITS = { maxConsecutive: 3, maxTotal: 20 } as const;

function withEnvironments(environments: AutoApprovalEnvironments | undefined): { environments?: AutoApprovalEnvironments } {
  return environments === undefined ? {} : { environments };
}

interface BlockCount {
  consecutive: number;
  total: number;
}

/** What the model reads when the judge blocks a call: the reason, and what to do instead. */
function autoModeBlockMessage(reason: string): string {
  return [
    `Permission for this action was denied by the auto mode safety classifier. Reason: ${reason}`,
    "Do not try to work around this denial — rephrasing, encoding, or reaching the same effect another way is blocked too. If other parts of the task don't need this action, continue with those. If it is genuinely needed, tell the user exactly what you want to run and why, and let them decide: their explicit go-ahead naming this action and its target clears most blocks, or they can approve it outside auto mode.",
  ].join("\n");
}

export interface PermissionManagerOptions extends AuthorizeProviders {
  readonly mode?: PermissionMode;
  readonly rules?: readonly PermissionRule[];
  /** Harness policy. Its deny and ask constraints also apply to cached grants and yolo. */
  readonly hostRules?: readonly PermissionRule[];
  readonly responder?: Responder;
  readonly cwd?: string;
  readonly pathClass?: PathClass;
  readonly environment?: GitWorkTreeEnvironment;
  /**
   * Name of the session's root environment. `cwd` / `pathClass` / `environment` above describe
   * it; a call on another environment of a multi-environment session is judged against its own.
   */
  readonly rootEnvironmentName?: string;
  readonly policyOverrides?: ReadonlyMap<string, PermissionPolicy>;
  /** The `auto`-mode judge. Consulted for would-prompt actions when `mode === "auto"`. */
  readonly autoApprover?: AutoApprover;
  /** Diagnostics for auto-mode judge outcomes and errors. */
  readonly logger?: Logger;
}

/**
 * Frame-scoped context for the `auto`-mode judge. The manager is a session-level
 * singleton (shared mode / rules / approval memory), but the transcript and tool registry
 * belong to ONE runtime frame — concurrent sub-agent frames each have their own. They are
 * therefore never stored on the manager: each frame binds its own via `createAuthorizer`.
 */
export interface AuthorizeProviders {
  /** The frame's address, which its auto-mode blocks count under. Default: the root agent. */
  readonly address?: string;
  readonly originOf?: AutoApprovalInput["originOf"];
  readonly onUsage?: AutoApprovalInput["onUsage"];
  readonly getTranscript?: () => readonly Message[];
  readonly getTools?: () => readonly Tool[];
  /** The frame's environments, for the judge (multi-environment sessions only). */
  readonly getEnvironments?: () => AutoApprovalEnvironments | undefined;
}

export class PermissionManager {
  private currentMode: PermissionMode;
  private readonly hostRules: readonly PermissionRule[];
  private readonly ruleList: PermissionRule[];
  private readonly sessionPatterns = new Set<string>();
  private readonly responder: Responder | undefined;
  private readonly cwd: string;
  private readonly pathClass: PathClass;
  private readonly environment: GitWorkTreeEnvironment | undefined;
  private readonly rootEnvironmentName: string | undefined;
  private readonly policies: PermissionPolicy[];
  private readonly autoApprover: AutoApprover | undefined;
  private readonly defaults: AuthorizeProviders;
  private readonly logger: Logger | undefined;
  /** Auto-mode blocks per agent. One agent's progress says nothing about another one that is stuck. */
  private readonly blocks = new Map<string, BlockCount>();

  constructor(options: PermissionManagerOptions = {}) {
    this.currentMode = options.mode ?? "manual";
    this.hostRules = (options.hostRules ?? []).map((rule) => PermissionRuleConfigSchema.parse(rule));
    // An explicit allow remains in the ordinary allow tier, below all denials and asks.
    this.ruleList = [
      ...(options.rules ?? []).map((rule) => PermissionRuleConfigSchema.parse(rule)),
      ...this.hostRules.filter((rule) => rule.decision === "allow"),
    ];
    this.responder = options.responder;
    this.cwd = options.cwd ?? "";
    this.pathClass = options.pathClass ?? "posix";
    this.environment = options.environment;
    this.rootEnvironmentName = options.rootEnvironmentName;
    this.autoApprover = options.autoApprover;
    const { getTranscript, getTools, originOf, onUsage, getEnvironments } = options;
    this.defaults = { getTranscript, getTools, originOf, onUsage, getEnvironments };
    this.logger = options.logger;

    const state: PermissionState = {
      mode: () => this.currentMode,
      rules: () => this.ruleList,
      sessionApprovalRulePatterns: () => [...this.sessionPatterns],
      cwd: () => this.cwd,
      pathClass: () => this.pathClass,
      environment: () => this.environment,
      rootEnvironmentName: () => this.rootEnvironmentName,
    };
    this.policies = createPolicies(state, options.policyOverrides);
  }

  get mode(): PermissionMode {
    return this.currentMode;
  }
  /** The approve-for-session grants made so far (approval-rule subjects), in grant order. */
  get sessionGrants(): readonly string[] {
    return [...this.sessionPatterns];
  }
  setMode(mode: PermissionMode): void {
    this.currentMode = mode;
  }
  addRule(rule: PermissionRule): void {
    this.ruleList.push(PermissionRuleConfigSchema.parse(rule));
  }

  /**
   * Bind frame-scoped judge context (this frame's live transcript + tool registry) to an
   * authorizer. Shared session state (mode/rules/approval memory) stays on the manager;
   * the providers live only in the returned closure, so concurrent frames can't overwrite
   * each other's.
   */
  createAuthorizer(providers: AuthorizeProviders): (ctx: ResolvedToolExecutionHookContext) => Promise<AuthorizeToolExecutionResult | undefined> {
    const frame = { ...this.defaults, ...providers };
    return (ctx) => this.authorizeWith(ctx, frame);
  }

  /** Standalone authorize: judge context falls back to the constructor-supplied providers. */
  readonly authorize = async (
    ctx: ResolvedToolExecutionHookContext,
  ): Promise<AuthorizeToolExecutionResult | undefined> => this.authorizeWith(ctx, this.defaults);

  /** Recheck on resume too, as the host policy may have changed since interruption. */
  hostConstraint(ctx: ResolvedToolExecutionHookContext): PermissionRule | undefined {
    let ask: PermissionRule | undefined;
    for (const rule of this.hostRules) {
      if (rule.decision === "allow" || !ruleAppliesTo(rule, ctx.environment, this.rootEnvironmentName)) continue;
      if (!matchPermissionRule({ rule, toolName: sourceNameOf(ctx), execution: ctx.plan })) continue;
      if (rule.decision === "deny") return rule;
      ask ??= rule;
    }
    return ask;
  }

  private async authorizeWith(
    ctx: ResolvedToolExecutionHookContext,
    providers: AuthorizeProviders,
  ): Promise<AuthorizeToolExecutionResult | undefined> {
    const address = providers.address ?? DEFAULT_ADDRESS;
    const constraint = this.hostConstraint(ctx);
    if (constraint?.decision === "deny") return hostDenial(ctx, constraint);
    let result: PermissionPolicyResult | undefined;
    let policyName: string | undefined;
    for (const policy of this.policies) {
      result = await policy.evaluate(ctx);
      if (result) {
        policyName = policy.name;
        break;
      }
    }

    // An explicit hook ask still respects hard denials. An allow can only replace
    // the ordinary fallback prompt, never a rule, mode guard or protected path.
    if (constraint?.decision === "ask" && result?.kind !== "deny") {
      result = { kind: "ask", classifierApprovable: false };
      policyName = "host-ask";
    } else if (ctx.permissionDecision === "ask" && result?.kind !== "deny") {
      result = { kind: "ask", classifierApprovable: false };
      policyName = "hook-ask";
    }
    if (ctx.permissionDecision === "allow" && policyName === "fallback-ask") return this.proceed(address);
    if (!result || result.kind === "approve") return this.proceed(address);
    if (result.kind === "deny") {
      return { block: true, reason: result.message ?? "Denied by permission policy.", blockDetails: permissionDenialDetails("blocked-by-permissions") };
    }

    // `auto` mode: hand this would-prompt action to the model judge instead of a human.
    // The static chain already short-circuited approve/deny above, so the judge only ever
    // sees genuine asks — including the safety floor (sensitive file / .git / cwd-outside),
    // which is what keeps the judge honest. `classifierApprovable === false` (e.g. an
    // explicit user ask rule) stays human-only. Fail-closed: a thrown judge escalates.
    if (this.currentMode === "auto" && this.autoApprover && result.classifierApprovable !== false) {
      let verdict: AutoApprovalVerdict | undefined;
      const startedAt = Date.now();
      ctx.onReview?.("started");
      try {
        verdict = await this.autoApprover.classify({
          ctx,
          originOf: providers.originOf,
          onUsage: providers.onUsage,
          transcript: providers.getTranscript?.() ?? [],
          approvalRule: ctx.plan.approvalRule,
          tools: providers.getTools?.(),
          ...withEnvironments(providers.getEnvironments?.()),
        });
        // Without this trail, a mis-tuned or dead judge is indistinguishable from "auto
        // mode just always asks" — every escalation looks like a normal approval prompt.
        this.logger?.log(verdict.decision === "allow" ? "debug" : "info", `auto-approval judge: ${verdict.decision}`, {
          toolName: ctx.toolCall.name,
          approvalRule: ctx.plan.approvalRule,
          durationMs: Date.now() - startedAt,
          ...(verdict.reason !== undefined ? { reason: verdict.reason } : {}),
          ...(verdict.category !== undefined ? { category: verdict.category } : {}),
        });
      } catch (error) {
        // judge unavailable → escalate to the human path below
        this.logger?.log("warn", "auto-approval judge threw; escalating to approval", {
          toolName: ctx.toolCall.name,
          approvalRule: ctx.plan.approvalRule,
          durationMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        ctx.onReview?.("ended");
      }
      if (verdict?.decision === "allow") return this.proceed(address); // judge cleared it → no prompt
      if (verdict?.decision === "block") {
        const reason = verdict.reason ?? "Blocked by the auto-approval judge.";
        const blocks = this.blocks.get(address) ?? { consecutive: 0, total: 0 };
        this.blocks.set(address, blocks);
        blocks.consecutive += 1;
        blocks.total += 1;
        const limits = AUTO_MODE_DENIAL_LIMITS;
        if (blocks.consecutive < limits.maxConsecutive && blocks.total < limits.maxTotal) {
          return {
            block: true,
            reason: autoModeBlockMessage(reason),
            blockDetails: permissionDenialDetails("automode-blocked", verdict.category),
          };
        }
        this.logger?.log("warn", "auto-mode denial limit reached; asking for approval instead", {
          toolName: ctx.toolCall.name,
          approvalRule: ctx.plan.approvalRule,
          consecutiveBlocks: blocks.consecutive,
          totalBlocks: blocks.total,
          reason,
        });
        this.blocks.delete(address);
      }
      // escalate, or a block past the denial limit → the responder / interrupt handling below
    }

    //   • no Responder injected here (the Runner-driven / durable path) → reify + bubble
    //     `interrupt`; the loop suspends and the Runner's onInterrupt decides live/durable.
    //   • a Responder IS injected (standalone / live use) → answer in place.
    if (this.responder === undefined) {
      return {
        interrupt: {
          kind: "approval",
          toolCallId: ctx.toolCall.id,
          toolName: ctx.toolCall.name,
          approvalRule: ctx.plan.approvalRule,
          policyName,
          display: ctx.plan.display,
          ...(ctx.environment !== undefined ? { environment: ctx.environment.name } : {}),
        },
      };
    }
    const response = await this.responder.requestApproval(
      {
        toolCallId: ctx.toolCall.id,
        toolName: ctx.toolCall.name,
        approvalRule: ctx.plan.approvalRule,
        display: ctx.plan.display,
        ...(ctx.environment !== undefined ? { environment: ctx.environment.name } : {}),
      },
      { signal: ctx.signal },
    );
    const resolved = result.resolveApproval?.(response);
    if (resolved?.kind === "deny") {
      return { block: true, reason: resolved.message ?? "Denied.", blockDetails: permissionDenialDetails("blocked-by-permissions") };
    }
    if (response.decision === "approved") {
      if (response.scope === "session" && !constraint) this.sessionPatterns.add(sessionGrantKey(grantSubject(ctx), ctx.environment));
      return this.proceed(address);
    }
    return {
      block: true,
      reason: response.feedback ?? `Tool ${ctx.toolCall.name} was ${response.decision} by the user.`,
      blockDetails: permissionDenialDetails("rejected-by-user"),
    };
  }

  /** The call goes ahead: the agent made progress, so its run of auto-mode blocks is over. */
  private proceed(address: string): undefined {
    const blocks = this.blocks.get(address);
    if (blocks) blocks.consecutive = 0;
    return undefined;
  }

  /**
   * The key a session grant for `approvalRule` is stored under: the rule itself on the root
   * environment, environment-qualified elsewhere (see `sessionGrantKey`).
   */
  grantKey(approvalRule: string, environment?: ToolCallEnvironment): string {
    return sessionGrantKey(approvalRule, environment);
  }

  /**
   * Record the user's answer. A session grant is scoped to `environment` (the call's) — or,
   * without one, stored as given: a restored grant arrives already keyed.
   */
  applyApproval(
    approvalRule: string,
    response: { decision: "approved" | "rejected" | "cancelled"; scope?: "session" },
    environment?: ToolCallEnvironment,
  ): boolean {
    if (response.decision === "approved") {
      if (response.scope === "session") this.sessionPatterns.add(sessionGrantKey(approvalRule, environment));
      return true;
    }
    return false;
  }
}

export function hostDenial(ctx: ResolvedToolExecutionHookContext, rule: PermissionRule): AuthorizeToolExecutionResult {
  const suffix = rule.reason ? ` Reason: ${rule.reason}` : "";
  return {
    block: true,
    reason: `Tool "${ctx.toolCall.name}" was denied by host permission rule.${suffix}`,
    blockDetails: permissionDenialDetails("blocked-by-permissions"),
  };
}
