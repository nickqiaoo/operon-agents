/**
 * `operon-agents` — the public API for building an application on a harness.
 *
 *   import { createHarness } from "operon-agents"
 *
 * This list is deliberate: every symbol here is one an application needs and one we commit to.
 * A symbol has one home. Built-in tools are on `operon-agents/tools`, and model, MCP, protocol
 * and tracing primitives on their own subpaths. Hosts composing a deployment use
 * `operon-agents/advanced`, and engine internals are on `operon-agents/internal`.
 */

// Harness and sessions.
export type { SessionManager, SessionAccess } from "./session-manager.ts";
export { createHarness, Harness, HarnessSession, HarnessBusyError, HarnessClosedError, HarnessConfigError, SessionAlreadyLoadedError, SessionAlreadyLoadingError, SessionDependencyMissingError, SessionPolicyViolationError } from "./harness.ts";
export type {
  ApprovalHandler,
  CreateSessionOptions,
  ForkSessionOptions,
  HarnessOptions,
  HarnessPermissionOptions,
  HarnessSessionState,
  HarnessSessionStatus,
  QuestionHandler,
  ResolveBindingsRequest,
  ResumeSessionOptions,
  SessionBindingKey,
  SessionBindings,
  SessionEnvironmentBinding,
  HarnessEnvironmentChange,
  SessionIdentity,
  SessionOpenInfo,
  SessionOpenedListener,
  SessionOperation,
  SessionOrigin,
} from "./harness.ts";
// Configuration: one session's setup, and the harness configuration a `config.toml` describes.
export { loadHarnessConfig, normalizeHarnessConfig, parseSessionConfig, resolveSessionConfig, mergeConfigs, SessionConfigSchema, SessionPolicySchema } from "operon-agents-core";
export type { HarnessConfig, SessionConfig, SessionPolicy } from "operon-agents-core";
export { parseHooksDocument } from "operon-agents-core";
export type { HookDef, HookEventType, HookRuntime, ParsedPluginHooks } from "operon-agents-core";
export { loadClaudeHooks } from "./claude-hooks.ts";
export { createServerHarness, type ServerHarness, type ServerDeploymentOptions } from "./server.ts";
export { createLocalHarness } from "./local.ts";
export type { LocalDeploymentOptions } from "./local.ts";

// Agents and tools.
export { SUBAGENT_WAIT, type SubagentExecutor, type SubagentTicket, type SubagentRequest, type SubagentCompletion, type SubagentRoute } from "operon-agents-core";
export { Agent, defineAgent, defineTool, handoff } from "operon-agents-core";
export type {
  AgentConfig,
  AgentGuardrails,
  AgentRunContext,
  FunctionToolDef,
  HandoffOptions,
  ResolveToolDef,
  Tool,
  ToolPlan,
  ToolResolveContext,
  ToolResult,
  ToolReturn,
  ToolRunContext,
  ToolOutput,
  ToolProgress,
  ToolTaskOptions,
  ToolTaskResponse,
  DetachResult,
} from "operon-agents-core";

// Running a session and reading its outcome.
export type {
  AgentEvent,
  AgentInput,
  ApprovalRequest,
  ApprovalResponse,
  CompletedRunResult,
  ExecutionUsage,
  FailedRunResult,
  GuardrailBlockedRunResult,
  InterruptAnswer,
  InterruptedRunResult,
  PendingRunInterrupt,
  QuestionRequest,
  QuestionResult,
  RunError,
  RunResult,
  RunStatus,
  SteerReceipt,
  StoppedRunResult,
} from "operon-agents-core";

// Reading a session's transcript without opening it (`harness.sessions.messages`).
export type {
  TranscriptCompactionItem,
  TranscriptItem,
  TranscriptMessageItem,
  TranscriptPage,
  TranscriptPageOptions,
} from "operon-agents-core";

// Errors a caller can branch on.
export {
  GuardrailTripwireError,
  SessionBusyError,
  SessionClosedError,
  SessionInterruptedError,
  SessionNotInterruptedError,
  SessionRepositoryConflictError,
  SessionRepositoryNotFoundError,
  SteerTargetNotFoundError,
} from "operon-agents-core";

// Permissions.
export type { AutoApprover, PermissionMode, PermissionRule } from "operon-agents-core";

// Models, messages and where tools run.
export { createModelManager, defineModel, LocalEnvironment } from "operon-agents-core";
export type {
  ChatModel,
  Environment,
  EnvironmentFactory,
  ImageContent,
  Message,
  ModelConnection,
  ModelManager,
  ModelProviderOptions,
  ModelSettings,
  TextContent,
  ThinkingLevel,
  Usage,
} from "operon-agents-core";

// Extending a harness.
export type { ExtensionActions, ExtensionAPI, ExtensionDefinition } from "./extensions/index.ts";
// Extension settings — what a host renders and edits through `harness.extensions`.
export { ExtensionSettingsInvalidError } from "./extensions/index.ts";
export type { ExtensionSettingsStore, ExtensionSettingsView, ExtensionStatus, SettingsFormat, SettingsIssue, SettingsSchema } from "./extensions/index.ts";
export type { McpServerConfig, McpRuntimeOptions, McpSessionService, McpEventOccurrence, McpClient, McpSubscription, McpTaskSnapshot } from "operon-agents-core";
