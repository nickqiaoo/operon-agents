import {
  clampThinkingLevel, hasApi, normalizeContext,
  type Api, type ApiOptionsMap, type Context, type Model, type ModelsApiStreamOptions,
  type ModelsSimpleStreamOptions, type ThinkingLevel, type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  adjustMaxTokensForThinking, buildBaseOptions, clampMaxTokensToContext,
  clampReasoning, clampThinkingBudgetToAnswerRoom,
} from "@earendil-works/pi-ai/api/simple-options";
import { PROVIDER_CONNECTION_OPTIONS, RUNTIME_OPTIONS, type LlmRequest, type ModelSettings } from "./model.ts";

const COMMON_OPTIONS = {
  temperature: true, maxTokens: true, reasoning: true, thinkingBudgets: true, toolChoice: true,
  samplingParams: true, cacheRetention: true, metadata: true, disableContinuation: true,
} satisfies Record<Exclude<keyof ModelSettings, "providerOptions">, true>;

export function isHostOption(key: string): boolean {
  return Object.hasOwn(RUNTIME_OPTIONS, key) || Object.hasOwn(PROVIDER_CONNECTION_OPTIONS, key);
}

export function isModelApi(api: string): api is keyof ApiOptionsMap {
  return Object.hasOwn(converters, api);
}

/** Undefined keeps pi's Simple dispatch, including on custom providers. A flat
 * request hook can opt into native fields too. Session affinity and HTTP hooks
 * alone never change the dispatch path. */
export function selectNativeOptions(
  api: Api, byApi: ModelSettings["providerOptions"], overrides: LlmRequest["providerOptions"],
): Readonly<Record<string, unknown>> | undefined {
  if (!isModelApi(api)) return undefined;
  const selected = byApi?.[api];
  if (selected !== undefined) {
    const keys = Object.keys(selected);
    const reserved = keys.find(isHostOption);
    if (reserved) throw new Error(`modelSettings.providerOptions.${api}.${reserved} is host-managed`);
    if (keys.length > 0) return selected;
  }
  if (overrides) {
    const native = Object.keys(overrides).some((key) => !Object.hasOwn(COMMON_OPTIONS, key) && !Object.hasOwn(RUNTIME_OPTIONS, key));
    const choice = overrides.toolChoice;
    if (native || (choice !== undefined && choice !== "auto" && choice !== "none")) return {};
  }
  return undefined;
}

type Conversion = {
  model: Model<Api>;
  context: TranscriptContext;
  options: ModelsSimpleStreamOptions & Record<string, unknown>;
  maxTokens: number;
  nativeCeiling: boolean;
};

function openAI({ model, options }: Conversion) {
  const level = options.reasoning ? clampThinkingLevel(model, options.reasoning) : "off";
  const off = model.api === "openai-codex-responses" && model.reasoning ? "none" : undefined;
  return {
    reasoningEffort: level === "off" ? off : level,
    // OpenAI adapters resolve per-level sampling defaults from the final effort.
    // Pre-merging the common level's defaults would overwrite the native level's.
    samplingParams: options.samplingParams,
    ...(model.api === "openai-completions" ? { thinkingBudgets: options.thinkingBudgets } : {}),
  };
}

/** Token-budget Claude models need room for both thinking and the visible answer. */
function claudeBudget({ model, context, options, maxTokens, nativeCeiling }: Conversion, level?: ThinkingLevel) {
  // Common maxTokens is an answer budget. A native maxTokens is already the
  // total response ceiling. Size the former with the actual native budget.
  // Native thinkingEnabled without a level uses pi's minimal (1024) default.
  const effective = level ?? "minimal";
  const budgets = typeof options.thinkingBudgetTokens === "number"
    ? { [clampReasoning(effective)!]: options.thinkingBudgetTokens }
    : level ? options.thinkingBudgets : undefined;
  const adjusted = adjustMaxTokensForThinking(maxTokens, model.maxTokens, effective, budgets);
  const ceiling = nativeCeiling ? maxTokens : clampMaxTokensToContext(model, context, adjusted.maxTokens);
  if (typeof options.thinkingBudgetTokens === "number" && options.thinkingBudgetTokens >= ceiling) {
    throw new Error("thinkingBudgetTokens must be smaller than the total response token limit");
  }
  return { maxTokens: ceiling, thinkingBudgetTokens: clampThinkingBudgetToAnswerRoom(adjusted.thinkingBudget, ceiling) };
}

function anthropic(input: Conversion) {
  const { model, options } = input;
  const level = options.reasoning;
  const enabled = options.thinkingEnabled ?? (level !== undefined);
  if (!enabled) return { thinkingEnabled: false };
  if (hasApi(model, "anthropic-messages") && model.compat?.forceAdaptiveThinking) {
    if (!level) return { thinkingEnabled: true };
    const fallback = level === "minimal" || level === "low" ? "low" : level === "medium" ? "medium" : "high";
    return { thinkingEnabled: true, effort: model.thinkingLevelMap?.[level] ?? fallback };
  }
  return { thinkingEnabled: true, ...claudeBudget(input, level) };
}

function bedrock(input: Conversion) {
  const { model, options: { reasoning, thinkingBudgets } } = input;
  if (!reasoning) return {};
  // Bedrock inference profiles can identify the underlying Claude model by display name only.
  const claude = /anthropic[./]claude/i.test(model.id) || /claude/i.test(model.name);
  const adaptive = [model.id, model.name].some((name) =>
    /opus-4-[678]|sonnet-4-6|(?:opus|sonnet|haiku|fable)-5/.test(name.toLowerCase().replace(/[\s_.:]+/g, "-")));
  if (!claude || adaptive) return { reasoning, thinkingBudgets };
  const { maxTokens, thinkingBudgetTokens } = claudeBudget(input, reasoning);
  return { reasoning, maxTokens, thinkingBudgets: { ...thinkingBudgets, [clampReasoning(reasoning)!]: thinkingBudgetTokens } };
}

async function google({ model, options }: Conversion) {
  if (options.thinking !== undefined) return {};
  const level = options.reasoning ? clampThinkingLevel(model, options.reasoning) : "off";
  if (level === "off" || (!hasApi(model, "google-generative-ai") && !hasApi(model, "google-vertex"))) {
    return { thinking: { enabled: false } };
  }
  // This module loads the Google SDK. Keep the other providers lazy.
  const g = await import("@earendil-works/pi-ai/api/google-shared");
  const resolved = g.resolveGoogleThinkingLevel(model, level);
  return { thinking: g.usesGoogleThinkingLevel(model)
    ? { enabled: true, level: g.toGoogleThinkingLevel(resolved) }
    : { enabled: true, budgetTokens: g.getGoogleBudget(model, resolved, options.thinkingBudgets) } };
}

async function googleInteractions({ model, options }: Conversion) {
  if (options.thinkingLevel !== undefined) return {};
  const level = clampThinkingLevel(model, options.reasoning ?? "off");
  if (level === "off" || !hasApi(model, "google-interactions")) return {};
  const { resolveGoogleThinkingLevel } = await import("@earendil-works/pi-ai/api/google-shared");
  return { thinkingLevel: resolveGoogleThinkingLevel(model, level) };
}

function mistral({ model, options }: Conversion) {
  if (options.promptMode !== undefined || options.reasoningEffort !== undefined) return {};
  const level = options.reasoning ? clampThinkingLevel(model, options.reasoning) : "off";
  const map = model.reasoning ? model.thinkingLevelMap : undefined;
  if (map) return { reasoningEffort: level === "off" ? map.off ?? undefined : map[level] ?? "high" };
  return model.reasoning && level !== "off" ? { promptMode: "reasoning" } : {};
}

/** pi exposes the shared Simple helpers but each adapter does its reasoning conversion
 * inside streamSimple, which drops native fields. Only reproduce that conversion here.
 * An API added to pi must make an explicit choice when the dependency is updated. */
const converters = {
  "openai-completions": openAI,
  "openai-responses": openAI,
  "openai-codex-responses": openAI,
  "azure-openai-responses": openAI,
  "anthropic-messages": anthropic,
  "bedrock-converse-stream": bedrock,
  "google-generative-ai": google,
  "google-vertex": google,
  "google-interactions": googleInteractions,
  "mistral-conversations": mistral,
  "pi-messages": null,
} satisfies Record<keyof ApiOptionsMap, null | ((input: Conversion) => object | Promise<object>)>;

export async function toApiOptions(
  model: Model<Api>, ctx: Context, options: Conversion["options"], nativeCeiling: boolean,
): Promise<ModelsApiStreamOptions<Api>> {
  // pi-messages consumes the common vocabulary directly and supplies its own defaults.
  const convert = isModelApi(model.api) ? converters[model.api] : undefined;
  if (!convert) return options;
  const context = normalizeContext(ctx);
  const base = buildBaseOptions(model, context, options);
  const converted = await convert({ model, context, options, maxTokens: base.maxTokens!, nativeCeiling });
  // Keep pi's context limit and the converted budget. Other explicit fields, including
  // transformHeaders (consumed by Models before provider dispatch), win over translations.
  const { reasoning, thinkingBudgets, deferred, maxTokens, samplingParams, ...explicit } = options;
  return { ...base, ...converted, ...explicit };
}
