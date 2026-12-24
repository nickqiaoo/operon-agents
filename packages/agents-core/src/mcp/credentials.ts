/**
 * Where an http MCP server's credentials come from when the host — not a config file — decides.
 *
 * A config can carry its own (`headers`, `bearerTokenEnvVar`) and a local host has the OAuth
 * service, whose sign-in is a browser redirect to 127.0.0.1. Neither fits a server: a config is
 * the same for every tenant, the process environment has no tenant boundary, and there is no
 * browser. The host chooses, stores and refreshes the credential. The built-in HTTP transport
 * keeps the current headers for one connection. It never persists or logs them, and the
 * credential stays outside the sandbox.
 *
 * Precedence for one http server: the config's own `headers` / `bearerTokenEnvVar`, then the
 * provider, then the OAuth service. A provider that returns nothing passes the server on.
 */
export interface McpCredentialRequest {
  readonly serverName: string;
  readonly url: string;
  /** The session the connection belongs to; empty for a set connected outside any session. */
  readonly sessionId: string;
}

export interface McpCredential {
  /** Stable upstream account identity, independent of token rotation. */
  readonly principal?: string;
  /** Sent on every request of this connection, over anything the transport sets itself. */
  readonly headers: Readonly<Record<string, string>>;
}

export interface McpCredentialProvider {
  /**
   * Asked on connect and reconnect. On HTTP 401 the built-in transport asks again, even without
   * `invalidate`, and retries the request once on the same MCP session. The replacement must
   * exist and have the same `principal`.
   */
  credentialsFor(request: McpCredentialRequest): McpCredential | undefined | Promise<McpCredential | undefined>;
  /**
   * Refresh or discard a cached credential before the next lookup. Requests rejected together
   * on one connection share this call and the lookup that follows.
   */
  invalidate?(request: McpCredentialRequest): void | Promise<void>;
}
