export type * from "./client.ts";
export type { McpSessionService, McpRuntimeOptions } from "./session-service.ts";
export type { MCPServer, MCPServerWithResources, MCPServerOptions, MCPToolErrorFunction } from "./server.ts";
export { TransportMCPServer, hasResources, withTimeout, DEFAULT_MCP_STARTUP_TIMEOUT_MS } from "./server.ts";

export type {
  MCPTool,
  MCPToolResult,
  MCPContentBlock,
  MCPResource,
  MCPResourceContent,
  MCPListResourcesResult,
  MCPReadResourceResult,
  MCPCallToolOptions,
  MCPPingOptions,
  MCPTransport,
  UnexpectedCloseReason,
  UnexpectedCloseListener,
} from "./types.ts";

export type { MCPToolFilter, MCPToolFilterStatic, MCPToolFilterCallable, MCPToolFilterContext } from "./filter.ts";
export { applyMcpToolFilter, createMCPToolStaticFilter } from "./filter.ts";

export { qualifyMcpToolName, sanitizeMcpNamePart, isMcpToolName } from "../tool/mcp-naming.ts";
export { convertMcpContentBlock, mcpResultToContent, MCP_MAX_IMAGE_PART_BYTES } from "./output.ts";

export { mcpToolProvider, wrapMcpTool, type McpToolCallOptions } from "./provider.ts";
export { mcpCapability } from "./capability.ts";
export type { MCPCapabilityOptions } from "./capability.ts";

export { serverFromConfig, mcpOAuthSettings, mcpServersCapability, createMcpServers, composeMcpServers, mcpConfigFingerprint, assertMcpTransportsPermitted, DEFAULT_RECONNECT_POLICY, McpTransportNotPermittedError } from "./manager.ts";
export type { McpCredential, McpCredentialProvider, McpCredentialRequest } from "./credentials.ts";
export type {
  McpServerStatus,
  McpTransportKind,
  McpServerView,
  McpServersHandle,
  McpServersCapabilityOptions,
  ServerFromConfigOptions,
  McpTransportFactory,
  McpStatusListener,
  ReconnectPolicy,
  KeepAlivePolicy,
  McpTimer,
} from "./manager.ts";
export { createMcpAuthTool, MCP_OAUTH_AUTHORIZATION_URL_UPDATE } from "./auth-tool.ts";
export type { CreateMcpAuthToolOptions } from "./auth-tool.ts";

export { MockMCPTransport } from "./mock-transport.ts";
export type { MockMCPFixture, MockMCPResource } from "./mock-transport.ts";

export {
  mcpStdioTransport,
  mcpStreamableHttpTransport,
  mergeStdioEnv,
  isTerminalTransportError,
  buildMcpHttpHeaders,
} from "./sdk-transport.ts";
export type { MCPStdioConfig, MCPHttpConfig } from "./sdk-transport.ts";

export { loadProjectMcpServers, loadMcpServers } from "./config-loader.ts";
export type { McpConfigTier, McpConfigLayerOptions, McpConfigLayer, LoadedMcpServers } from "./config-loader.ts";

export {
  McpOAuthService,
  McpOAuthClientProvider,
  AlreadyAuthorizedError,
  JsonFileStore,
  MemoryMcpCredentialStore,
  startCallbackServer,
  frameworkHomeDir,
  mcpCredentialsDir,
  defaultMcpCredentialsDir,
  mcpOAuthStoreKey,
} from "./oauth/index.ts";
export type {
  McpOAuthServiceOptions,
  BeginAuthorizationOptions,
  BeginAuthorizationResult,
  McpOAuthProviderOptions,
  McpOAuthClientSettings,
  McpCredentialStore,
  CallbackServerOptions,
  CallbackServer,
  CallbackResult,
} from "./oauth/index.ts";
export { connectMcpClient } from "./host-client.ts";
export type { ConnectMcpClientOptions } from "./host-client.ts";
