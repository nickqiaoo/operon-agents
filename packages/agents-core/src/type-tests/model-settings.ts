/** Checked by tsc, excluded from the published package. */
import type { AgentConfig, LlmRequest, ModelSettings, SessionConfig } from "../index.ts";

const settings = {
  reasoning: "high",
  disableContinuation: true,
  providerOptions: {
    "openai-responses": { serviceTier: "priority", reasoningSummary: "detailed" },
    "openai-codex-responses": { textVerbosity: "high" },
    "anthropic-messages": { thinkingDisplay: "omitted", toolChoice: { type: "tool", name: "lookup" } },
    "google-vertex": { thinking: { enabled: true, level: "HIGH" } },
  },
} satisfies ModelSettings;

void ({ name: "agent", modelSettings: settings } satisfies AgentConfig);
void ({ messages: [], params: settings } satisfies LlmRequest);
void ({ modelSettings: settings } satisfies SessionConfig);

// @ts-expect-error Provider aliases are not pi API names.
void ({ modelSettings: { providerOptions: { openai: {} } } } satisfies SessionConfig);
// @ts-expect-error Native options are specific to their API.
void ({ providerOptions: { "anthropic-messages": { serviceTier: "priority" } } } satisfies ModelSettings);
// @ts-expect-error Native enum values retain pi's type.
void ({ providerOptions: { "openai-responses": { reasoningSummary: "verbose" } } } satisfies ModelSettings);
// @ts-expect-error Authentication belongs to the model manager.
void ({ providerOptions: { "openai-completions": { apiKey: "key" } } } satisfies ModelSettings);
// @ts-expect-error A session cannot re-enable SDK retries.
void ({ modelSettings: { providerOptions: { "openai-responses": { maxRetries: 1 } } } } satisfies SessionConfig);
