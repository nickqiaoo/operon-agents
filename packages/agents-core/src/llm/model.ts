import type {
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Message,
  ThinkingBudgets,
  ThinkingLevel,
  ToolSchema,
} from "../protocol/index.ts";
import type { ApiOptionsMap, ModelsSimpleStreamOptions, ProviderRequestOptions } from "@earendil-works/pi-ai";

export type { ThinkingBudgets, ThinkingLevel };

/** Owned by the host, the running turn, or the provider's auth store. Session settings
 * are serializable and can come from a remote client or a project file. */
type RuntimeOption = keyof ProviderRequestOptions | "transformHeaders" | "onProviderStreamEvent"
  | "sessionId" | "transport" | "websocketConnectTimeoutMs" | "deferred";

export const RUNTIME_OPTIONS = {
  signal: true, telemetry: true, apiKey: true, fetch: true, env: true, headers: true, identity: true,
  timeoutMs: true, maxRetries: true, maxRetryDelayMs: true, transport: true, websocketConnectTimeoutMs: true,
  onPayload: true, onResponse: true, onProviderStreamEvent: true, transformHeaders: true,
  sessionId: true, deferred: true,
} satisfies Record<RuntimeOption, true>;

/** Additional host-only options on specific pi APIs. */
export const PROVIDER_CONNECTION_OPTIONS = {
  client: true, bearerToken: true, profile: true, azureBaseUrl: true, azureResourceName: true,
} as const;

/** Options keyed by the resolved model's pi API, e.g. `"openai-responses"`. The API
 * determines the type of toolChoice, reasoning controls and other native fields. */
export type ModelProviderOptions = {
  readonly [A in keyof ApiOptionsMap]?: Readonly<Omit<ApiOptionsMap[A], RuntimeOption | keyof typeof PROVIDER_CONNECTION_OPTIONS>>;
};

/** Common generation settings on agents, sessions and individual requests. The
 * matching API entry takes precedence over the common settings for that request. */
export type ModelSettings = Readonly<Omit<ModelsSimpleStreamOptions, RuntimeOption>> & {
  readonly providerOptions?: ModelProviderOptions;
};

export interface LlmRequest {
  readonly systemPrompt?: string;
  readonly messages: readonly Message[];
  /** Top-level tools. Tools that become available later in the conversation are declared
   *  by `system` messages in `messages` (pi's `toolsAdded`). */
  readonly tools?: readonly ToolSchema[];
  readonly params?: ModelSettings;
  /** Flat, trusted per-request overrides and callbacks installed by the host or extensions.
   * For model selection across APIs use `params.providerOptions` instead. */
  readonly providerOptions?: Readonly<Record<string, unknown>>;
}

/** What came back from one HTTP request. A connection failure has no `status`. */
export interface HttpExchange {
  readonly status?: number;
  /** Lower-cased names. */
  readonly headers: Readonly<Record<string, string>>;
}

export interface CallOptions extends Readonly<Pick<ModelsSimpleStreamOptions, "signal" | "telemetry" | "onProviderStreamEvent">> {
  /**
   * Called after every HTTP request, failed ones included, unlike pi's `onResponse`. Not called
   * for APIs that accept no custom `fetch`: Google, Vertex and Bedrock.
   */
  readonly onHttpExchange?: (exchange: HttpExchange) => void;
}

export interface StreamResultOptions {
  readonly onEvent?: (event: AssistantMessageEvent) => void;
}

export async function streamResult(
  stream: AssistantMessageEventStream,
  options: StreamResultOptions = {},
): Promise<AssistantMessage> {
  if (options.onEvent !== undefined) {
    for await (const event of stream) {
      options.onEvent(event);
    }
  }
  return stream.result();
}
