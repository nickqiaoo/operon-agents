import type { Client } from "@modelcontextprotocol/client";
import { createSdkClient } from "./sdk-client.ts";
import type { OAuthClientProvider } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { ClientCapabilities, Implementation } from "@modelcontextprotocol/client";
import type { McpServerConfig } from "../config/schema.ts";
import { buildMcpHttpHeaders, mergeStdioEnv } from "./sdk-transport.ts";
import { DEFAULT_MCP_STARTUP_TIMEOUT_MS, withTimeout } from "./server.ts";

/**
 * A raw MCP client for a host — a product that is itself an MCP client (an MCP Apps host, a
 * gateway), as opposed to an agent consuming tools through `MCPServer`/`mcpServersCapability`.
 *
 * The agent path hides the SDK client behind a tool-oriented transport. A host needs what that
 * hides: declaring its own client capabilities (`io.modelcontextprotocol/ui`, elicitation),
 * reading the server's capabilities and `extensions`, answering server-initiated requests,
 * listening to notifications, and sending requests whose result is not a plain tool result
 * (`input_required`). This connects one and hands the SDK client over as is.
 */
export interface ConnectMcpClientOptions {
  /** Label used in errors (`MCP server "<name>" timed out …`). */
  readonly name: string;
  readonly config: McpServerConfig;
  readonly clientInfo?: Implementation;
  readonly capabilities?: ClientCapabilities;
  /** For an http server signed in through the host. Omitted: no OAuth. */
  readonly oauthProvider?: OAuthClientProvider;
  /** Resolves `bearerTokenEnvVar`. Default: `process.env`. */
  readonly envLookup?: (name: string) => string | undefined;
  /** Registers request and notification handlers before the handshake, so none is missed. */
  readonly setup?: (client: Client) => void;
}

const DEFAULT_CLIENT_INFO: Implementation = { name: "operon", version: "0.0.0" };

export async function connectMcpClient(options: ConnectMcpClientOptions): Promise<Client> {
  const { name, config } = options;
  const client = createSdkClient(options.clientInfo ?? DEFAULT_CLIENT_INFO, { capabilities: options.capabilities ?? {} }, config.protocol);
  options.setup?.(client);
  const transport = createTransport(options);
  const timeout = config.startupTimeoutMs ?? DEFAULT_MCP_STARTUP_TIMEOUT_MS;
  try {
    // Bounds the whole handshake, spawn included: a server that never answers initialize must not
    // hang the host.
    await withTimeout(client.connect(transport, { timeout }), timeout, name, () => {
      void transport.close().catch(() => {});
    });
  } catch (error) {
    await transport.close().catch(() => {});
    throw error;
  }
  if (client.getProtocolEra() === "legacy") client.acceptResultType("tools/call", "input_required");
  return client;
}

function createTransport(options: ConnectMcpClientOptions): StdioClientTransport | StreamableHTTPClientTransport {
  const { name, config } = options;
  if (config.transport === "stdio") {
    if (config.command === undefined) throw new Error(`MCP server "${name}" has no command.`);
    return new StdioClientTransport({
      command: config.command,
      ...(config.args !== undefined ? { args: [...config.args] } : {}),
      ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
      env: mergeStdioEnv(config.env),
    });
  }
  if (config.url === undefined) throw new Error(`MCP server "${name}" has no url.`);
  const headers = buildMcpHttpHeaders(
    {
      name,
      url: config.url,
      ...(config.headers !== undefined ? { headers: config.headers } : {}),
      ...(config.bearerTokenEnvVar !== undefined ? { bearerTokenEnvVar: config.bearerTokenEnvVar } : {}),
    },
    options.envLookup ?? ((key) => process.env[key]),
  );
  return new StreamableHTTPClientTransport(new URL(config.url), {
    ...(headers !== undefined ? { requestInit: { headers } } : {}),
    ...(options.oauthProvider !== undefined ? { authProvider: options.oauthProvider } : {}),
  });
}
