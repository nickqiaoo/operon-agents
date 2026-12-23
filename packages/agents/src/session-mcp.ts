/**
 * Which MCP servers a session sees, and where each connection comes from.
 *
 * What it SEES is its configuration's to say (`config.mcp`). Where a connection comes from is
 * worked out here, per server: the set the process shares, the pool shared by the sessions of one
 * directory, or a connection of the session's own. A connection is shared only when it is the same
 * server — same name, same configuration — and only with a session that may share at all.
 */
import {
  allowedMcpTransports, composeMcpServers, mcpConfigFingerprint, mcpServersCapability,
  type Capability, type McpOAuthService, type McpServerConfig, type McpServersCapabilityOptions, type McpServersHandle,
} from "operon-agents-core";
import type { SessionCapabilityContext } from "./harness-options.ts";
import { HarnessConfigError } from "./errors.ts";
import { workspaceMcpCapability, type WorkspaceMcpPool } from "./workspace-mcp.ts";

export interface SessionMcpSources {
  /**
   * Share MCP connections per DIRECTORY: a server the session sees that is also declared here (the
   * directory's own, e.g. its `mcp.json`) is borrowed from `pool` under the session's `workDir`,
   * so the sessions open there run one set. Not consulted where the process shares a set of its
   * own (`shared.mcpServers`). See {@link WorkspaceMcpPool}.
   */
  readonly workspaceMcp?: { readonly pool: WorkspaceMcpPool; readonly servers?: Record<string, McpServerConfig> };
  /**
   * The workspace directories this session's own MCP servers are told about (MCP `roots`; an
   * stdio server with no `cwd` also starts in the first). With `workspaceMcp`, defaults to the
   * session's `workDir`. A process-wide set serves every directory and gets none.
   */
  readonly mcpRoots?: readonly string[];
  /**
   * Sent as `_meta` with every MCP tool call this session makes, on its own connections and the
   * ones it only views alike. The kernel never reads it: it is how a host tells its own servers
   * which of its sessions is calling, without a connection per session.
   */
  readonly mcpCallMeta?: McpServersCapabilityOptions["callMeta"];
  /** How this session's own MCP connections are made, for a host with a transport of its own.
   *  Connections the session only views (the process's, a directory pool's) were made elsewhere. */
  readonly mcpTransportFactory?: McpServersCapabilityOptions["transportFactory"];
  /** Signs the session's own servers in. Defaults to the process's service, except under
   *  `policy.strictIsolation`. */
  readonly oauthService?: McpOAuthService;
}

/** Nothing derived from the harness's own machine or account reaches this session: it brought its
 *  own environment, or it is one tenant among many. */
export function isolatedFromProcess(ctx: Pick<SessionCapabilityContext, "bindings" | "policy">): boolean {
  return ctx.policy.strictIsolation === true || ctx.bindings.environment !== undefined;
}

/** The process environment has no tenant boundary: a token read from it is every tenant's. */
export function assertNoSharedTokens(servers: Readonly<Record<string, { readonly bearerTokenEnvVar?: string | undefined }>>): void {
  for (const [name, server] of Object.entries(servers)) {
    if (server.bearerTokenEnvVar === undefined) continue;
    throw new HarnessConfigError(`MCP server "${name}" reads its token from the process environment (bearerTokenEnvVar), which every tenant on this host shares; hand it out per session with bindings.mcpCredentials instead.`);
  }
}

export interface SessionMcpPlan {
  /** Connected for this session, and closed with it. */
  readonly own: Record<string, McpServerConfig>;
  /** Viewed in the set the process shares. */
  readonly viewed?: McpServersHandle;
  /** Borrowed from the directory's pool. */
  readonly borrowed?: { readonly pool: WorkspaceMcpPool; readonly servers: Record<string, McpServerConfig> };
}

type PlanContext = Pick<SessionCapabilityContext, "bindings" | "config" | "policy" | "shared">;

/** Decide each server's connection. `undefined`: the session has no MCP at all. */
export function planSessionMcp(
  ctx: PlanContext,
  workspace: SessionMcpSources["workspaceMcp"],
  pluginServers: Readonly<Record<string, McpServerConfig>> = {},
): SessionMcpPlan | undefined {
  const configured = ctx.config.mcp as { readonly servers: Record<string, McpServerConfig> } | false | undefined;
  if (configured === false) return undefined;
  // A shared connection was signed in as somebody else than a session with credentials of its own.
  const mayShare = !isolatedFromProcess(ctx) && ctx.bindings.mcpCredentials === undefined;
  const processSet = mayShare ? ctx.shared.mcpServers : undefined;
  const pool = mayShare && processSet === undefined ? workspace?.pool : undefined;
  const offered = { ...pluginServers, ...workspace?.servers };

  if (configured === undefined) {
    // Nobody named a set, so the session sees all it is offered.
    if (processSet !== undefined) return { own: {}, viewed: processSet };
    if (Object.keys(offered).length === 0) return undefined;
    return checked(ctx, pool !== undefined ? { own: {}, borrowed: { pool, servers: offered } } : { own: offered });
  }
  const own: Record<string, McpServerConfig> = {};
  const shared: Record<string, McpServerConfig> = {};
  const lender = processSet !== undefined ? ctx.shared.mcpServerConfigs : pool !== undefined ? offered : undefined;
  for (const [name, config] of Object.entries(configured.servers)) {
    const lent = lender?.[name];
    const target = lent !== undefined && mcpConfigFingerprint(lent) === mcpConfigFingerprint(config) ? shared : own;
    target[name] = config;
  }
  const names = Object.keys(shared);
  if (names.length === 0) return Object.keys(own).length > 0 ? checked(ctx, { own }) : undefined;
  return checked(ctx, processSet !== undefined
    ? { own, viewed: composeMcpServers(new Map(names.map((name) => [name, processSet]))) }
    : { own, borrowed: { pool: pool!, servers: shared } });
}

function checked(ctx: PlanContext, plan: SessionMcpPlan): SessionMcpPlan {
  if (ctx.policy.strictIsolation === true) assertNoSharedTokens(plan.own);
  return plan;
}

/** The session's `mcp` capability, or undefined when it sees no server. */
export function sessionMcpCapability(
  ctx: SessionCapabilityContext,
  sources: SessionMcpSources,
  pluginServers?: Readonly<Record<string, McpServerConfig>>,
): Capability | undefined {
  const plan = planSessionMcp(ctx, sources.workspaceMcp, pluginServers);
  if (plan === undefined) return undefined;
  const options: McpServersCapabilityOptions = {
    sessionOptions: ctx.bindings.mcpRuntime,
    ownerKey: ctx.ownerKey,
    oauthService: sources.oauthService ?? (ctx.policy.strictIsolation === true ? undefined : ctx.shared.oauthService),
    allowedTransports: allowedMcpTransports(ctx.policy),
    credentials: ctx.bindings.mcpCredentials,
    transportFactory: sources.mcpTransportFactory,
    roots: sources.mcpRoots ?? (sources.workspaceMcp !== undefined ? [ctx.workDir] : undefined),
    callMeta: sources.mcpCallMeta,
  };
  return plan.borrowed !== undefined
    ? workspaceMcpCapability({ ...plan.borrowed, workDir: ctx.workDir, overlay: plan.own, overlayOptions: options })
    : mcpServersCapability(plan.own, { ...options, sharedServers: plan.viewed });
}
