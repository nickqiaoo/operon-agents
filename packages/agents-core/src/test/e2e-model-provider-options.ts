/** Exercise real pi adapters. Stop at onPayload so no credentials or server are needed. */
import assert from "node:assert/strict";
import type { ApiOptionsMap, Model, ProviderStreams } from "@earendil-works/pi-ai";
import { THINKING_LEVELS } from "@earendil-works/pi-ai/providers/model-schema";
import {
  createModelManager, createProvider, endpointModel,
  type ChatModel, type LlmRequest, type ModelProviderOptions, type ModelSettings,
} from "../llm/index.ts";

const common: ModelSettings = {
  reasoning: "medium", thinkingBudgets: { medium: 2555 }, temperature: 0.25, maxTokens: 4096,
};
const request: LlmRequest = {
  messages: [{ role: "user", content: "hello", timestamp: 42 }],
  systemPrompt: "system",
  tools: [{ name: "test", description: "A test tool", parameters: { type: "object", properties: {} } }],
  providerOptions: { onPayload() { throw new Error("invalid configuration reached adapter"); } },
};
const provider = "test-gateway";
const baseUrl = "https://test-gateway.invalid/v1";
const codexKey = "local." + btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "local" } })) + ".test";

type Case = {
  [A in keyof ApiOptionsMap]: [
    api: A, id: string, options: NonNullable<ModelProviderOptions[A]>, expected: object,
    descriptor?: Partial<Model<A>>,
  ]
}[keyof ApiOptionsMap];

const cases: Case[] = [
  ["openai-responses", "gpt-5", { serviceTier: "priority", reasoningSummary: "detailed" },
    { service_tier: "priority", reasoning: { effort: "medium", summary: "detailed" } }],
  ["openai-completions", "qwen", { reasoningEffort: "high", toolChoice: "required" },
    { reasoning_effort: "high", tool_choice: "required", top_p: 0.85 },
    { samplingParamsByThinkingLevel: { medium: { top_p: 0.6 }, high: { top_p: 0.85 } } }],
  ["openai-codex-responses", "gpt-5", { serviceTier: "priority", textVerbosity: "high" },
    { service_tier: "priority", text: { verbosity: "high" } }],
  ["azure-openai-responses", "gpt-5", { azureDeploymentName: "deployment", reasoningSummary: "concise" },
    { model: "deployment", reasoning: { effort: "medium", summary: "concise" } }],
  ["anthropic-messages", "claude-opus-4-6", { thinkingDisplay: "omitted" },
    { thinking: { type: "adaptive", display: "omitted" }, output_config: { effort: "low" } },
    { compat: { forceAdaptiveThinking: true }, thinkingLevelMap: { medium: "low" } }],
  ["anthropic-messages", "claude-sonnet-4-5", { thinkingDisplay: "omitted" },
    { max_tokens: 6651, thinking: { type: "enabled", budget_tokens: 2555, display: "omitted" } }],
  ["google-generative-ai", "gemini-2.5-flash", { thinking: { enabled: true, budgetTokens: 2345 } },
    { config: { thinkingConfig: { thinkingBudget: 2345 } } }],
  ["google-vertex", "gemini-3-pro", { thinking: { enabled: true, level: "HIGH" } },
    { config: { thinkingConfig: { thinkingLevel: "HIGH" } } }],
  ["google-interactions", "gemini-helium", { thinkingLevel: "high" },
    { generation_config: { thinking_level: "high" } }],
  ["mistral-conversations", "mistral", { reasoningEffort: "low" },
    { reasoningEffort: "low" }, { thinkingLevelMap: { medium: "high" } }],
  ["bedrock-converse-stream", "anthropic.claude-sonnet-4-5", { thinkingDisplay: "omitted" },
    { inferenceConfig: { maxTokens: 6651 }, additionalModelRequestFields: { thinking: { budget_tokens: 2555, display: "omitted" } } }],
  ["bedrock-converse-stream", "anthropic.claude-opus-4-6", { requestMetadata: { project: "test" } },
    { requestMetadata: { project: "test" }, inferenceConfig: { maxTokens: 4096 } }],
  ["pi-messages", "chat", { toolChoice: "required" }, { options: { toolChoice: "required", reasoning: "medium" } }],
];

async function capture(model: ChatModel, params: ModelSettings, stream: boolean, overrides?: LlmRequest["providerOptions"]) {
  let body: unknown;
  const req = {
    ...request, params,
    providerOptions: { ...overrides, onPayload(payload: unknown) { body = payload; throw new Error("stop before send"); } },
  };
  const result = stream ? await model.stream(req).result() : await model.complete(req);
  assert.ok(body, `${model.api} did not produce a payload: ${result.errorMessage}`);
  return body;
}

for (const [api, id, native, expected, facts] of cases) {
  const manager = createModelManager({ builtins: false });
  const descriptor = { ...endpointModel({ provider, api, id, reasoning: true, baseUrl, maxTokens: 32_000 }), ...facts };
  const adapter: ProviderStreams = await import(`@earendil-works/pi-ai/api/${api}`);
  const paths: string[] = [];
  manager.models.setProvider(createProvider({
    id: provider, name: provider, baseUrl, models: [descriptor],
    auth: { apiKey: { name: "test", resolve: async () => ({ auth: { apiKey: "dummy" }, source: "test" }) } },
    api: {
      stream(...args) { paths.push("native"); return adapter.stream(...args); },
      streamSimple(...args) { paths.push("simple"); return adapter.streamSimple(...args); },
    },
  }));
  const model = manager.resolve(`${provider}/${id}`, {
    apiKey: api === "openai-codex-responses" ? codexKey : "dummy",
    // google-interactions takes its OAuth token from this header, not from the key.
    connection: { transport: "sse", ...(api === "google-interactions" ? { headers: { authorization: "Bearer dummy" } } : {}) },
  });
  const other = api === "openai-responses" ? "anthropic-messages" : "openai-responses";
  for (const reasoning of [undefined, ...THINKING_LEVELS]) {
    const params: ModelSettings = {
      ...common, reasoning, toolChoice: "auto", cacheRetention: "long", disableContinuation: true,
      metadata: { user_id: "test" }, samplingParams: { top_p: 0.95 },
    };
    const simple = await capture(model, { ...params, providerOptions: { [other]: { temperature: 0.99 } } }, false);
    const identical = await capture(model, { ...params, providerOptions: { [api]: { temperature: 0.25 } } }, true);
    assert.deepEqual(identical, simple, `${api}/${id} must preserve pi's common settings at ${reasoning ?? "off"}`);
    assert.deepEqual(paths.splice(0), ["simple", "native"]);
  }
  const settings = { ...common, providerOptions: { [api]: native, [other]: { temperature: 0.99 } } };
  assert.partialDeepStrictEqual(await capture(model, settings, true), expected);
  assert.partialDeepStrictEqual(await capture(model, settings, false), expected);
  assert.deepEqual(paths, ["native", "native"]);
  if (api === "openai-responses") {
    assert.partialDeepStrictEqual(await capture(model, common, false, { serviceTier: "priority" }), { service_tier: "priority" });
    assert.partialDeepStrictEqual(await capture(model, settings, true, { serviceTier: "flex" }), { service_tier: "flex" });
    // JavaScript callers can construct requests without the session config parser.
    for (const params of [{ apiKey: "invalid" }, { providerOptions: { [api]: { maxRetries: 8 } } }]) {
      const result = await model.complete({ ...request, params: params as ModelSettings });
      assert.match(result.errorMessage ?? "", /host-managed/);
    }
  }
  if (api === "anthropic-messages" && !facts?.compat?.forceAdaptiveThinking) {
    const budget = { thinkingBudgetTokens: 8192 };
    const enabled = { thinkingEnabled: true, ...budget };
    assert.partialDeepStrictEqual(await capture(model, { maxTokens: 4096, providerOptions: { [api]: enabled } }, true),
      { max_tokens: 12_288, thinking: { type: "enabled", budget_tokens: 8192 } });
    const invalid = await model.complete({ ...request, params: { providerOptions: { [api]: { ...enabled, maxTokens: 4096 } } } });
    assert.match(invalid.errorMessage ?? "", /thinkingBudgetTokens/);
    assert.partialDeepStrictEqual(await capture(model, { ...common, providerOptions: { [api]: budget } }, false),
      { max_tokens: 12_288, thinking: { budget_tokens: 8192 } });
    const absolute = { maxTokens: 10_000, ...budget };
    assert.partialDeepStrictEqual(await capture(model, { ...common, providerOptions: { [api]: absolute } }, true),
      { max_tokens: 10_000, thinking: { budget_tokens: 8192 } });
  }
  console.log(`ok ${api}/${id} — Simple parity, native stream and completion`);
}
