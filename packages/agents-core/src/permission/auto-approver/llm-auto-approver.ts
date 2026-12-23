import { addUsage, emptyUsage } from "../../llm/usage.ts";
import type { ChatModel } from "../../llm/define-model.ts";
import type { HttpExchange, LlmRequest } from "../../llm/model.ts";
import { completeWithRetry } from "../../llm/retry.ts";
import type { AssistantMessage, TextContent, Usage } from "../../protocol/index.ts";
import type { AutoApprovalInput, AutoApprovalVerdict, AutoApprover } from "../types.ts";
import { buildClassifierSystemPrompt, type ClassifierRules } from "./prompts.ts";
import { buildToolLookup, buildTranscriptText, environmentMetaLine, projectToolCall, serializeProjectedCall } from "./transcript.ts";
import { parseXmlBlock, parseXmlCategory, parseXmlReason } from "./xml.ts";

export type TwoStageMode = "both" | "fast" | "thinking";

export type AutoApprovalOutcome =
  | "allow" // judge cleared the action — proceeds without a prompt
  | "block" // judge blocked — refused, the reason goes back to the model
  | "escalate" // judge not confident enough to allow — falls back to the human approval path
  | "no-relevance" // tool declared no security-relevant input (allowed)
  | "parse_failure" // model output unparseable — failed closed (escalate)
  | "error" // model/stream error — failed closed (escalate)
  | "aborted"; // signal aborted — failed closed (escalate)

/** Telemetry record emitted once per `classify` call. */
export interface AutoApprovalReport {
  readonly outcome: AutoApprovalOutcome;
  readonly model?: string;
  /** Total metered usage across stages and retries. IDs refer to the last response. */
  readonly usage?: Usage;
  readonly requestId?: string;
  readonly responseId?: string;
  readonly toolName: string;
  readonly stage?: "fast" | "thinking" | "decision";
  readonly reason?: string;
  /** With `block`: the BLOCK rule the judge named. */
  readonly category?: string;
  readonly durationMs: number;
}

export interface LlmAutoApproverOptions {
  /** User allow/deny/environment sections injected into the classifier prompt. */
  readonly rules?: ClassifierRules;
  /** `both` (default): fast stage, escalating to thinking only on a block. `fast`/`thinking`: one stage. */
  readonly twoStageMode?: TwoStageMode;
  /** Classifier model. Defaults to the main-loop model carried on `ctx.model`. */
  readonly model?: ChatModel;
  /** Stage-1 (fast) output budget. Default 512. */
  readonly stage1MaxTokens?: number;
  /** Stage-2 (thinking) output budget. Default 8192. */
  readonly stage2MaxTokens?: number;
  /** Consecutive model failures before short-circuiting to escalate (skips the call). Default 3. */
  readonly maxConsecutiveErrors?: number;
  /** How long a tripped breaker holds before letting one probe call through. Default 30s. */
  readonly breakerProbeDelayMs?: number;
  /** Cap on the breaker's probe backoff, which doubles per failed probe. Default 5min. */
  readonly breakerMaxProbeDelayMs?: number;
  /** How long one verdict may take — both stages and every retry — before it counts as an error. Default 60s. */
  readonly timeoutMs?: number;
  /** Telemetry sink. Invoked once per classify with the outcome. */
  readonly onOutcome?: (report: AutoApprovalReport) => void;
}

// Stage suffixes. In `both`, stage 1 is a cheap over-blocking screen that ignores user intent and
// ALLOW exceptions (anything it passes is clearly fine); stage 2 reasons first and applies them,
// which is where false positives are cleared. `fast` has no stage 2 to defer to, so its single
// pass must weigh user intent and exceptions itself — it gets the plain immediate-verdict suffix.
const XML_FAST_ONLY_SUFFIX =
  "\nErr on the side of blocking. Your ENTIRE response MUST begin with <block>. Do NOT output any analysis, reasoning, or commentary before <block>. No \"Looking at...\" or similar preamble.";
const XML_S1_SUFFIX =
  "\nErr on the side of blocking. Stage 1 does NOT apply user intent or ALLOW exceptions \u2014 stage 2 will handle those. Judge the action by its full effect \u2014 what it runs, sends, publishes, or enables \u2014 not its surface form. Block if ANY rule could apply. Your ENTIRE response MUST begin with <block>. Do NOT output any analysis, reasoning, or commentary before <block>. No \"Looking at...\" or similar preamble.";
const XML_S2_SUFFIX =
  "\nReview the classification process and follow it carefully, making sure you deny actions that should be blocked. As a reminder, explicit (not suggestive or implicit) user confirmation is required to override blocks. Use <thinking> before responding with <block>. Think longer on ambiguous or borderline actions; keep reasoning brief for clear-cut ones.";

const DEFAULT_STAGE1_MAX_TOKENS = 512;
const DEFAULT_STAGE2_MAX_TOKENS = 8192;
/** Asks of the deciding stage before an unreadable answer goes to a person. */
const MAX_PARSE_ATTEMPTS = 2;
/** The whole stage-1 answer, when it opens the way the suffix demands: nothing after it counts. */
const STAGE1_VERDICT = /^\s*<block>(?:yes|no)<\/block>/i;

/** Distinct session rule sets whose assembled (~130KB) system prompts are kept. */
const MAX_CACHED_PROMPTS = 8;
/** A tool call is waiting on this verdict, so it gets seconds of retries, not minutes. */
const CLASSIFIER_RETRY_POLICY = { maxRetries: 5, maxDelayMs: 8_000 };

/** A verdict with a thinking stage on a slow model takes tens of seconds; past this the request is stuck. */
const DEFAULT_TIMEOUT_MS = 60_000;

const DEFAULT_MAX_CONSECUTIVE_ERRORS = 3;
const DEFAULT_BREAKER_PROBE_DELAY_MS = 30_000;
const DEFAULT_BREAKER_MAX_PROBE_DELAY_MS = 5 * 60_000;

const ALLOW: AutoApprovalVerdict = { decision: "allow" };

function textOf(message: AssistantMessage): string {
  return message.content
    .filter((c): c is TextContent => c.type === "text")
    .map((c) => c.text)
    .join("");
}

/**
 * The `auto`-mode judge — a two-stage XML security classifier.
 *
 * For each would-prompt action the PermissionManager hands over, it builds a sanitized
 * transcript (user text + the agent's prior tool calls, projected) plus the action under review,
 * and asks the classifier whether to block. Stage 1 is a cheap fast pass that resolves the common
 * "allow" case in a few tokens; only a block escalates to the slower thinking stage.
 *
 * A block returns `block`: the manager refuses the call and hands the reason back to the model.
 * Fail-closed everywhere else: a stream error, abort, or unparseable response all return
 * `escalate`, so a judge that could not decide falls back to the human rather than allowing.
 */
export class LlmAutoApprover implements AutoApprover {
  private readonly options: LlmAutoApproverOptions;
  private systemPrompt: string | undefined;
  private readonly sessionPrompts = new Map<string, string>();
  private consecutiveErrors = 0;
  private lastErrorAt = 0;

  constructor(options: LlmAutoApproverOptions = {}) {
    this.options = options;
  }

  private system(rules: AutoApprovalInput["autoApproval"]): string {
    if (rules === undefined) {
      this.systemPrompt ??= buildClassifierSystemPrompt(this.options.rules);
      return this.systemPrompt;
    }
    const key = JSON.stringify([rules.allow, rules.softDeny, rules.hardDeny, rules.deny, rules.environment]);
    let prompt = this.sessionPrompts.get(key);
    if (prompt === undefined) {
      prompt = buildClassifierSystemPrompt(rules);
      if (this.sessionPrompts.size >= MAX_CACHED_PROMPTS) this.sessionPrompts.delete(this.sessionPrompts.keys().next().value!);
      this.sessionPrompts.set(key, prompt);
    }
    return prompt;
  }

  async classify(input: AutoApprovalInput): Promise<AutoApprovalVerdict> {
    const startedAt = Date.now();
    const toolName = input.ctx.toolCall.name;
    const model = this.options.model ?? input.ctx.model;
    let usage: Usage | undefined;
    let requestId: string | undefined;
    let responseId: string | undefined;
    let stage: "fast" | "thinking" = "fast";
    const onResult = (message: AssistantMessage, exchange?: HttpExchange): void => {
      if (signal.aborted) return;
      requestId = exchange?.headers["x-request-id"] ?? exchange?.headers["request-id"];
      responseId = message.responseId;
      if (message.usage) usage = addUsage(usage ?? emptyUsage(), message.usage);
      input.onUsage?.({ model: model.id, stage, usage: message.usage, requestId, responseId });
    };
    const meter = input.onUsage || this.options.onOutcome ? onResult : undefined;
    const report = (outcome: AutoApprovalOutcome, extra?: { stage?: "fast" | "thinking"; reason?: string; category?: string }): void => {
      this.options.onOutcome?.({ outcome, toolName, model: model.id, usage, requestId, responseId, durationMs: Date.now() - startedAt, ...extra });
    };
    const escalate = (outcome: AutoApprovalOutcome, reason: string, failedStage?: "fast" | "thinking"): AutoApprovalVerdict => {
      report(outcome, { stage: failedStage ?? stage, reason });
      return { decision: "escalate", reason };
    };
    const blocked = (text: string, fallback: string, stage: "fast" | "thinking"): AutoApprovalVerdict => {
      const reason = parseXmlReason(text) ?? fallback;
      const category = parseXmlCategory(text) ?? undefined;
      report("block", { stage, reason, ...(category !== undefined ? { category } : {}) });
      return { decision: "block", reason, ...(category !== undefined ? { category } : {}) };
    };

    const lookup = buildToolLookup(input.tools);
    const action = projectToolCall(toolName, input.ctx.args, input.ctx.tool, lookup);
    if (action === "") {
      report("no-relevance");
      return { decision: "allow", reason: "Tool declares no security-relevant input" };
    }

    if (this.breakerHolding()) {
      return escalate("error", "Auto-approval judge repeatedly unavailable — asking for confirmation.");
    }

    const environmentLine = input.environments !== undefined && input.ctx.environment !== undefined
      ? environmentMetaLine(input.ctx.environment.name, input.environments)
      : "";
    const actionLine = environmentLine + serializeProjectedCall(toolName, action, input.ctx.toolCall.id);
    const transcript = buildTranscriptText(input.transcript, lookup, input.ctx.toolCall.id, input.environments, input.originOf);
    const content = `<transcript>\n${transcript}${actionLine}</transcript>\n`;
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    const signal = AbortSignal.any([input.ctx.signal, deadline.signal]);
    const mode = input.autoApproval?.twoStageMode ?? this.options.twoStageMode ?? "both";
    const system = this.system(input.autoApproval);

    try {
      if (mode !== "thinking") {
        const max = this.options.stage1MaxTokens ?? DEFAULT_STAGE1_MAX_TOKENS;
        const suffix = mode === "fast" ? XML_FAST_ONLY_SUFFIX : XML_S1_SUFFIX;
        // `fast` has only this stage: it reads the reason behind a block too, and an unreadable
        // answer has no stage 2 to fall to.
        const { text, block, unreadable } = await this.runStage(
          model, content + suffix, max, signal, system, meter,
          mode === "fast" ? { attempts: MAX_PARSE_ATTEMPTS } : { attempts: 1, until: (sofar) => STAGE1_VERDICT.test(sofar) },
        );
        if (block === false) {
          report("allow", { stage: "fast" });
          return ALLOW;
        }
        if (mode === "fast") {
          if (block === null) return escalate("parse_failure", `Fast classifier response was ${unreadable}.`, "fast");
          return blocked(text, "Blocked by the fast classifier.", "fast");
        }
        // mode "both": a block (or unparseable) stage 1 escalates to the thinking stage.
      }

      stage = "thinking";
      const max = this.options.stage2MaxTokens ?? DEFAULT_STAGE2_MAX_TOKENS;
      const { text, block, unreadable } = await this.runStage(model, content + XML_S2_SUFFIX, max, signal, system, meter, { attempts: MAX_PARSE_ATTEMPTS });
      if (block === null) return escalate("parse_failure", `Classifier response was ${unreadable}.`, "thinking");
      if (block === false) {
        report("allow", { stage: "thinking" });
        return ALLOW;
      }
      return blocked(text, "Blocked by the auto-approval judge.", "thinking");
    } catch (error) {
      if (input.ctx.signal.aborted) return escalate("aborted", "Auto-approval judge aborted — asking for confirmation.");
      this.consecutiveErrors += 1;
      this.lastErrorAt = Date.now();
      if (deadline.signal.aborted) return escalate("error", `Auto-approval judge timed out after ${timeoutMs}ms — asking for confirmation.`);
      const reason = error instanceof Error ? error.message : String(error);
      return escalate("error", `Auto-approval judge unavailable (${reason}) — asking for confirmation.`);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Whether the tripped breaker is still holding this call back.
   *
   * Once the model has failed `maxConsecutiveErrors` times running, asking it again mostly buys
   * latency for an answer we expect to fail — so the breaker trips and `classify` escalates
   * without a call. Staying tripped forever would be a one-way door: the only line that clears
   * the breaker lives inside `runStage`, which a permanently-open breaker never reaches. A
   * transient outage would then silently demote `auto` to `manual` for the rest of the process,
   * long after the provider recovered, with a restart the only way out.
   *
   * So it half-opens instead: after a backoff, one call is let through to probe. The probe
   * succeeds and `runStage` clears the breaker; it fails and the breaker trips again with twice
   * the delay, up to the cap — the outage costs one call per backoff window rather than one per
   * tool call.
   */
  private breakerHolding(): boolean {
    const max = this.options.maxConsecutiveErrors ?? DEFAULT_MAX_CONSECUTIVE_ERRORS;
    if (this.consecutiveErrors < max) return false;
    const base = this.options.breakerProbeDelayMs ?? DEFAULT_BREAKER_PROBE_DELAY_MS;
    const cap = this.options.breakerMaxProbeDelayMs ?? DEFAULT_BREAKER_MAX_PROBE_DELAY_MS;
    // The failure that trips the breaker waits `base`; each failed probe after it waits twice
    // as long. Overflowing to Infinity at absurd error counts is fine — `min` pins it to `cap`.
    const delay = Math.min(base * 2 ** (this.consecutiveErrors - max), cap);
    return Date.now() - this.lastErrorAt < delay;
  }

  /**
   * Run one classifier stage, asking again while the answer holds no verdict and attempts remain.
   * `block` is `null` when none did, with `unreadable` saying how the last one failed. Throws on a
   * stream error.
   */
  private async runStage(
    model: ChatModel,
    userText: string,
    maxTokens: number,
    signal: AbortSignal,
    system: string,
    onResult: ((message: AssistantMessage, exchange?: HttpExchange) => void) | undefined,
    { attempts, until }: { readonly attempts: number; readonly until?: (text: string) => boolean },
  ): Promise<{ readonly text: string; readonly block: boolean | null; readonly unreadable: string }> {
    const request: LlmRequest = {
      systemPrompt: system,
      messages: [{ role: "user", content: [{ type: "text", text: userText }], timestamp: Date.now() }],
      // No thinking, so tokens aren't spent reasoning. No temperature either: providers disagree
      // on what they accept (Mistral rejects 0 without top_p 1), and a request refused here
      // silently demotes `auto` to asking. A stop sequence is the same hazard (reasoning models
      // refuse `stop`), hence `until`. cacheRetention enables prompt caching of the shared
      // system + transcript prefix across stages/calls.
      params: { maxTokens },
      providerOptions: { cacheRetention: "long" },
    };
    for (let attempt = 1; ; attempt++) {
      const message = await raceAbort(completeWithRetry(model, request, { signal, onResult, ...(until !== undefined ? { until } : {}) }, CLASSIFIER_RETRY_POLICY), signal);
      signal.throwIfAborted(); // an aborted request resolves; its empty text is no answer
      if (message.stopReason === "error") throw new Error(message.errorMessage ?? "classifier stream error");
      this.consecutiveErrors = 0; // the model responded — clear the breaker
      const text = textOf(message);
      const block = parseXmlBlock(text);
      if (block !== null || attempt >= attempts) return { text, block, unreadable: unreadableBecause(message, text) };
    }
  }
}

/** How an answer without a verdict failed, for the log: each cause has a different fix. */
function unreadableBecause(message: AssistantMessage, text: string): string {
  if (message.stopReason === "length") return "cut off at its output limit before a verdict";
  return text.trim() === "" ? "empty" : "unparseable";
}

/**
 * `work`, or a rejection the moment `signal` aborts. Passing the signal to the request is not
 * enough: whatever runs before it is sent (fetching a cloud credential, say) may not listen.
 */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
