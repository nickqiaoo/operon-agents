import { z } from "zod";
import { CACHE_RETENTIONS, THINKING_LEVELS } from "@earendil-works/pi-ai/providers/model-schema";
import { isHostOption, isModelApi } from "../llm/api-options.ts";
import type { ModelSettings } from "../llm/model.ts";
import { HookDefConfigSchema } from "../capabilities/user-hooks/schema.ts";
import { parseHooksDocument } from "../plugins/hooks.ts";
import { PermissionRuleConfigSchema } from "../permission/rule-schema.ts";

export { PermissionRuleConfigSchema, PermissionRuleScopeSchema } from "../permission/rule-schema.ts";
export type { PermissionRuleConfig, PermissionRuleScope } from "../permission/rule-schema.ts";

// `auto`-mode judge tuning: the classifier's rule sections (each one, when set, replaces the
// built-in list — a `"$defaults"` entry splices the built-in list back in), plus which classifier
// stages to run. Honoured from the user tier only: the project and local tiers live in the
// repository, and a repository must not get to tell the judge what is safe (see resolveFromFiles).
export const AutoApprovalConfigSchema = z.object({
  allow: z.array(z.string()).default([]),
  softDeny: z.array(z.string()).default([]),
  hardDeny: z.array(z.string()).default([]),
  /** @deprecated read as `softDeny`. */
  deny: z.array(z.string()).default([]),
  environment: z.array(z.string()).default([]),
  twoStageMode: z.enum(["both", "fast", "thinking"]).optional(),
});

export const PermissionConfigSchema = z.object({
  mode: z.enum(["manual", "workspace", "yolo", "auto"]).optional(),
  rules: z.array(PermissionRuleConfigSchema).default([]),
  autoApproval: AutoApprovalConfigSchema.optional(),
});

export const LoopControlSchema = z.object({
  maxStepsPerTurn: z.number().int().positive().optional(),
  maxRetriesPerStep: z.number().int().nonnegative().optional(),
  maxTurns: z.number().int().positive().optional(),
});

export const ThinkingConfigSchema = z.object({
  mode: z.enum(["auto", "on", "off"]),
  effort: z.enum(["low", "medium", "high"]).optional(),
});

const sharedGenerationFields = {
  temperature: z.number().optional(),
  maxTokens: z.number().int().positive().optional(),
  samplingParams: z.record(z.string(), z.unknown()).optional(),
  cacheRetention: z.enum(CACHE_RETENTIONS).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  disableContinuation: z.boolean().optional(),
};

/** Keep credentials, callbacks and transport overrides out of saved sessions and project
 * files. New API-specific fields pass through without duplicating pi's provider types. */
const nativeSettings = z.looseObject(sharedGenerationFields).superRefine((fields, ctx) => {
  for (const key of Object.keys(fields)) {
    if (isHostOption(key)) ctx.addIssue({ code: "custom", path: [key], message: "This option is host-managed" });
  }
});

export const ModelSettingsSchema: z.ZodType<ModelSettings> = z.strictObject({
  ...sharedGenerationFields,
  reasoning: z.enum(THINKING_LEVELS).optional(),
  thinkingBudgets: z.strictObject({
    minimal: z.number().int().nonnegative().optional(),
    low: z.number().int().nonnegative().optional(),
    medium: z.number().int().nonnegative().optional(),
    high: z.number().int().nonnegative().optional(),
  }).optional(),
  toolChoice: z.enum(["auto", "none"]).optional(),
  providerOptions: z.record(z.string().refine(isModelApi, "Expected a pi chat API id"), nativeSettings).optional(),
});

// A pre-registered OAuth client for an MCP server (Codex `.mcp.json` `oauth` block). When set, the
// login flow uses this client instead of dynamic client registration — for providers that don't
// support DCR (GitHub, Slack) and publish a public client for local agents.
export const McpOAuthClientConfigSchema = z.object({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1).optional(),
  // Fixed loopback port for the callback listener (the provider registered it). Random when unset.
  callbackPort: z.number().int().min(1).max(65535).optional(),
  // Exact redirect URI the provider registered; its port and path drive the callback listener.
  callbackUrl: z.string().url().optional(),
});

// Codex writes `.mcp.json` in snake_case (`bearer_token_env_var`, `oauth.client_id`, …). Rename
// those keys to the camelCase config spelling before validation so a plugin's server config keeps
// them instead of having zod strip them as unknown keys.
const MCP_SNAKE_CASE_KEYS: Readonly<Record<string, string>> = {
  bearer_token_env_var: "bearerTokenEnvVar",
  allowed_tools: "allowedTools",
  blocked_tools: "blockedTools",
  startup_timeout_ms: "startupTimeoutMs",
  tool_timeout_ms: "toolTimeoutMs",
  auto_background_ms: "autoBackgroundMs",
};
const MCP_OAUTH_SNAKE_CASE_KEYS: Readonly<Record<string, string>> = {
  client_id: "clientId",
  client_secret: "clientSecret",
  callback_port: "callbackPort",
  callback_url: "callbackUrl",
};

function renameKeys(value: Record<string, unknown>, keys: Readonly<Record<string, string>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    const renamed = keys[key];
    // An explicit camelCase key wins over its snake_case twin.
    if (renamed !== undefined && renamed in value) continue;
    out[renamed ?? key] = v;
  }
  return out;
}

function normalizeMcpServerKeys(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const out = renameKeys(value as Record<string, unknown>, MCP_SNAKE_CASE_KEYS);
  // Hosts and other agents' config formats offer a separate "sse" type; here every URL-based
  // server goes through the one http transport.
  for (const key of ["type", "transport"]) {
    if (out[key] === "sse") out[key] = "http";
  }
  const oauth = out["oauth"];
  if (typeof oauth === "object" && oauth !== null && !Array.isArray(oauth)) {
    out["oauth"] = renameKeys(oauth as Record<string, unknown>, MCP_OAUTH_SNAKE_CASE_KEYS);
  }
  return out;
}

const McpServerConfigObjectSchema = z.object({
  // spelling. Accept both, but normalise output to `transport`.
  type: z.enum(["stdio", "http"]).optional(),
  transport: z.enum(["stdio", "http"]).optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  cwd: z.string().optional(),
  url: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  allowedTools: z.array(z.string()).optional(),
  blockedTools: z.array(z.string()).optional(),
  // env, and opt-in keep-alive ping.
  enabled: z.boolean().optional(),
  startupTimeoutMs: z.number().int().min(1).optional(),
  toolTimeoutMs: z.number().int().min(1).optional(),
  protocol: z.enum(["auto", "legacy", "2026-07-28"]).optional(),
  autoBackgroundMs: z.number().int().positive().optional(),
  bearerTokenEnvVar: z.string().min(1).optional(),
  keepAliveIntervalMs: z.number().int().min(1).optional(),
  keepAliveTimeoutMs: z.number().int().min(1).optional(),
  oauth: McpOAuthClientConfigSchema.optional(),
  // OAuth scopes to request. Overrides what the server's protected-resource metadata advertises.
  scopes: z.array(z.string().min(1)).optional(),
}).superRefine((value, ctx) => {
  if (value.type !== undefined && value.transport !== undefined && value.type !== value.transport) {
    ctx.addIssue({
      code: "custom",
      path: ["transport"],
      message: '`transport` must match `type` when both are provided',
    });
  }
}).transform(({ type, transport, ...rest }) => ({
  ...rest,
  // A bare `{ url }` can only be a network server; everything else keeps the stdio default.
  transport: transport ?? type ?? (rest.command === undefined && rest.url !== undefined ? "http" : "stdio"),
}));

export const McpServerConfigSchema = z.preprocess(normalizeMcpServerKeys, McpServerConfigObjectSchema);

export { HookDefConfigSchema };

export const HooksConfigSchema = z.preprocess((value, ctx) => {
  if (typeof value !== "object" || !value || Array.isArray(value)) return value;
  const parsed = parseHooksDocument(value);
  for (const diagnostic of parsed.diagnostics) {
    if (diagnostic.severity !== "info") ctx.addIssue({ code: "custom", message: diagnostic.message });
  }
  return parsed.hooks;
}, z.array(HookDefConfigSchema));

export const PluginRefSchema = z.object({
  source: z.enum(["local-path", "zip-url", "github"]),
  ref: z.string(),
  enabled: z.boolean().default(true),
});

// ── Session-overridable pieces shared by the harness file and `SessionConfig` ──────────────

/** `false` turns skills off for the session; an object is handed to the skills capability. */
export const SkillsConfigSchema = z.union([
  z.literal(false),
  z.strictObject({ roots: z.array(z.string()).optional(), includeDefaultRoots: z.boolean().optional() }),
]);

/** `false` turns subagents (and the Agent/Workflow tools) off for the session. */
export const SubagentsConfigSchema = z.union([
  z.literal(false),
  z.strictObject({
    workflowTool: z.boolean().optional(),
    maxConcurrent: z.number().int().positive().optional(),
  }),
]);

/**
 * How instructions that changed since a conversation started reach the model: the date, AGENTS.md
 * files and `appendSystemPrompt`. The system prompt is the front of every request, so changing it
 * makes the provider process the whole conversation again instead of reading it from its cache.
 *
 * - `append` (default): keep the prompt the conversation started with and say what changed in a
 *   message. The next compaction, which starts a new prefix anyway, moves the change into the prompt.
 * - `replace`: change the prompt. The old version is gone, at the price of one uncached request.
 * - `keep`: keep the old version until the next compaction, and say nothing.
 */
export const InstructionUpdatesSchema = z.enum(["append", "replace", "keep"]);

export type InstructionUpdates = z.output<typeof InstructionUpdatesSchema>;

/**
 * What no session configuration can override: the host's statement about every session it opens.
 * Lives on the harness (`HarnessConfig.policy`), never on a session.
 */
export const SessionPolicySchema = z.strictObject({
  /** Require a non-empty user ID at creation, restore and fork. Enabled by the server preset. */
  requireUserId: z.boolean().optional(),
  /** Every session is one tenant's among many: nothing process-shared reaches it, MCP over http only,
   *  and it must bring its own environment. */
  strictIsolation: z.boolean().optional(),
  allowedMcpTransports: z.array(z.enum(["stdio", "http"])).optional(),
  /** Let a session's stored configuration carry inline MCP secrets (`headers`, `env`,
   *  `oauth.clientSecret`). Off by default; ignored under `strictIsolation`. */
  allowInlineMcpSecrets: z.boolean().optional(),
  permission: z
    .strictObject({
      /** Modes a session may run in. A mode outside the list is refused, never downgraded. */
      allowedModes: z.array(z.enum(["manual", "workspace", "yolo", "auto"])).optional(),
      /** Host deny and ask apply even in yolo mode and after a session grant. */
      rules: z.array(PermissionRuleConfigSchema).optional(),
    })
    .optional(),
});

export const AgentFrameworkConfigSchema = z.object({
  /** Default model for sessions that name none: a `provider/model` id. */
  model: z.string().min(1).optional(),
  modelSettings: ModelSettingsSchema.optional(),
  /** Name of a registered agent sessions run by default. */
  agent: z.string().min(1).optional(),
  /** Names of the registered tools the default agent may draw on by default (see `SessionConfig.tools`). */
  tools: z.array(z.string().min(1)).optional(),
  /** Tools sessions never offer by default (see `SessionConfig.disabledTools`). */
  disabledTools: z.array(z.string().min(1)).optional(),
  appendSystemPrompt: z.string().optional(),
  instructionUpdates: InstructionUpdatesSchema.optional(),
  /** Per-extension session parameters by extension id; `false` skips that extension. */
  extensions: z.record(z.string(), z.unknown()).optional(),
  skills: SkillsConfigSchema.optional(),
  subagents: SubagentsConfigSchema.optional(),
  policy: SessionPolicySchema.optional(),
  eventPublication: z.enum(["immediate", "committed"]).optional(),
  /** Default working directory for new sessions. */
  workDir: z.string().min(1).optional(),
  permission: PermissionConfigSchema.default({ rules: [] }),
  loopControl: LoopControlSchema.default({}),
  thinking: ThinkingConfigSchema.optional(),
  mcpServers: z.record(z.string(), McpServerConfigSchema).default({}),
  hooks: HooksConfigSchema.default([]),
  plugins: z.array(PluginRefSchema).default([]),
  // Plugin marketplace registries (https/file URLs or local paths) to browse for installable
  // plugins. The framework provides the loader; the product/UI chooses the registries.
  pluginMarketplaces: z.array(z.string()).default([]),
  flags: z.record(z.string(), z.boolean()).default({}),
});

export type PermissionConfig = z.infer<typeof PermissionConfigSchema>;
export type LoopControl = z.infer<typeof LoopControlSchema>;
export type ThinkingConfig = z.infer<typeof ThinkingConfigSchema>;
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;
export type McpOAuthClientConfig = z.infer<typeof McpOAuthClientConfigSchema>;
export type HookDefConfig = z.infer<typeof HookDefConfigSchema>;
export type PluginRef = z.infer<typeof PluginRefSchema>;
export type AgentFrameworkConfig = z.infer<typeof AgentFrameworkConfigSchema>;
export type SessionPolicy = z.infer<typeof SessionPolicySchema>;
export type SkillsConfig = z.infer<typeof SkillsConfigSchema>;
export type SubagentsConfig = z.infer<typeof SubagentsConfigSchema>;

export function parseConfig(input: unknown): AgentFrameworkConfig {
  return AgentFrameworkConfigSchema.parse(input ?? {});
}
