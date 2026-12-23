/**
 * The local composition root — every convention a single-environment, single-operator app runs on,
 * bundled in one place: disk sessions under `<homeDir>/sessions`, the local environment, a rotating
 * file log, file-backed MCP credentials, disk-discovered agent profiles, and the cron extension.
 *
 * The paired server preset lives in server.ts. Both assemble a standard Harness.
 */
import { createClaudeHookSettings } from "./claude-hooks.ts";
import { homedir } from "node:os";
import { localCronPersistence } from "./cron/persist.ts";
import { cronExtension } from "./cron/index.ts";
import { createModelManagerFromConfig } from "./providers.ts";
import type { ModelManager } from "operon-agents-core";
import { LocalInstructions, LocalSkills } from "./local-cache.ts";
import { WorkspaceMcpPool } from "./workspace-mcp.ts";
import { join, resolve } from "node:path";
import {
  type HarnessConfig,
  type HookDef,
  type HookRuntime,
  type Logger,
  type McpServerConfig,
  type PluginManager,
  DiskSessionRepository,
  McpOAuthService,
  RotatingFileSink,
  loadHarnessConfig,
  loadAgentProfiles,
  resolveGlobalLogPath,
  sinkLogger,
} from "operon-agents-core";
import {
  createHarness,
  defaultCapabilities,
  isolatedFromProcess,
  Harness,
  HarnessConfigError,
  type HarnessOptions,
} from "./harness.ts";

export interface LocalDeploymentOptions<TContext = unknown> extends Omit<HarnessOptions<TContext>, "config"> {
  /**
   * App home root — sessions (`<homeDir>/sessions`), MCP creds, logs, and disk-discovered agent
   * profiles all live under it. Defaults to `~/.agents`. (`homeDir` is a local-deployment concept;
   * the harness itself only knows `HarnessInfrastructure.sessionRepository`.)
   */
  readonly homeDir?: string;
  /** Evict quiet sessions with reproducible bindings. Per-open caller bindings pin the
   * instance. Use resolveBindings to reconstruct resources on each open. */
  readonly sessionIdleTimeoutMs?: number;
  readonly config?: HarnessConfig;
  /**
   * MCP servers every session sees unless its own configuration says otherwise — the same thing as
   * `config.defaults.mcp.servers`, which these are laid over. Borrowed per work directory as sessions open.
   */
  readonly mcpServers?: Record<string, McpServerConfig>;
  /** Installed-plugin manager, if any. Loaded once here, then handed out as `HarnessInfrastructure.pluginManager`. */
  readonly pluginManager?: PluginManager;
  /** User hooks already built as HookDefs, run for every session ahead of the ones its
   *  configuration names (`config.defaults.hooks`, or a session's own). */
  readonly hooks?: readonly HookDef[];
  /** Trusted settings files to import, in order. Applies to every session on this harness. */
  readonly claudeHookSettings?: readonly string[];
  /** Watch only the explicit Claude hook settings paths. Off by default. */
  readonly watchSettings?: boolean;
  readonly hookRuntime?: HookRuntime;
  /** Discover agent profiles from disk (`<homeDir>/agents` + `<cwd>/.agents/agents`). Default true. */
  readonly loadDiskProfiles?: boolean;
  /** Diagnostics logger. Defaults to a rotating file under `<homeDir>/logs`. */
  readonly logger?: Logger;
  /** Compact as if the window were no larger than this. Defaults to the model's own window. */
  readonly maxContextTokens?: number;
  /** {@link HarnessOptions.modelManager}. Omitted, it is built from `<homeDir>/providers.toml`. */
  readonly modelManager?: ModelManager;
  /** Skip reading `<homeDir>/providers.toml` entirely. Ignored when `modelManager` is given. */
  readonly loadConfiguredProviders?: boolean;
}

/**
 * Build `HarnessOptions` wired for a local, single-environment deployment.
 *
 * Configuration is whatever the caller passes as `config`. Without one the preset reads the
 * `config.toml` files itself — `loadHarnessConfig({ homeDir, cwd })`, user < project < local. A host
 * that wants the files plus its own adjustments loads them, edits the result, and passes it.
 *
 * The options are for ONE harness: its session capabilities use what its `infrastructure` opened.
 */
export async function localHarnessOptions<TContext>(
  options: Omit<LocalDeploymentOptions<TContext>, "sessionIdleTimeoutMs">,
): Promise<HarnessOptions<TContext>> {
  if ("sessionIdleTimeoutMs" in options) throw new HarnessConfigError("sessionIdleTimeoutMs needs the harness itself; pass it to createLocalHarness");
  const { homeDir: home, mcpServers, pluginManager, hooks, claudeHookSettings, watchSettings, hookRuntime, loadDiskProfiles, logger, maxContextTokens, modelManager, loadConfiguredProviders, infrastructure, sessionCapabilities, extensions, ...engine } = options;
  const skills = new LocalSkills();
  const instructions = new LocalInstructions();
  /** Built with the rest of the infrastructure, which is up before any session opens. */
  let workspaceMcp: WorkspaceMcpPool | undefined;
  const homeDir = home ?? join(homedir(), ".agents");
  // The servers every session sees by default are one set, however they were named: in the
  // configuration, or through this preset's own option. A session that names its servers replaces it.
  const loadedConfig = options.config ?? await loadHarnessConfig({ homeDir, cwd: process.cwd() });
  const imported = claudeHookSettings?.length ? await createClaudeHookSettings(claudeHookSettings, watchSettings === true, logger) : undefined;
  const configured = loadedConfig.defaults.mcp;
  const defaultServers = configured === false ? undefined : { ...(configured?.servers ?? {}), ...(mcpServers ?? {}) };
  const config: HarnessConfig = {
    ...loadedConfig,
    defaults: {
      ...loadedConfig.defaults,
      ...(defaultServers !== undefined && Object.keys(defaultServers).length > 0 ? { mcp: { servers: defaultServers } } : {}),
    },
    // One user, one disk: the session store is exactly as trusted as the config file beside it,
    // so a server's inline secret may be stored with the session it was given to.
    policy: { allowInlineMcpSecrets: true, ...(loadedConfig.policy ?? {}) },
  };
  // Agent profiles come from disk here; the server preset supplies them externally instead.
  const extraSubagentProfiles =
    options.extraSubagentProfiles ??
    ((loadDiskProfiles ?? true)
      ? await loadAgentProfiles({ homeDir, cwd: config.workDir ?? process.cwd() })
      : undefined);
  // Installed plugins are read ONCE per process, not per session: the manager is a harness-tier
  // object, and `session.plugins.reload()` is the explicit refresh.
  if (pluginManager !== undefined) await pluginManager.load();
  // Configured endpoints are resolved once per harness, not per session: the registry is a
  // harness-tier object, and a session only ever reads it.
  const runtime =
    modelManager ??
    ((loadConfiguredProviders ?? true)
      ? await createModelManagerFromConfig({ homeDir })
      : undefined);

  return {
    ...engine,
    config,
    ...(extraSubagentProfiles !== undefined ? { extraSubagentProfiles } : {}),
    ...(runtime !== undefined ? { modelManager: runtime } : {}),
    infrastructure: async () => {
      const fromHost = await infrastructure?.();
      const oauthService = fromHost?.oauthService ?? new McpOAuthService({ homeDir });
      const pool = workspaceMcp = new WorkspaceMcpPool({ oauthService });
      const localLogger = logger ?? sinkLogger(new RotatingFileSink({ path: resolveGlobalLogPath({ homeDir }) }));
      const stopWatching = imported?.watch?.(fromHost?.logger ?? localLogger);
      return {
        readLocalInstruction: (path, read) => instructions.read(path, read),
        sessionRepository: new DiskSessionRepository(homeDir),
        logger: localLogger,
        oauthService,
        ...(pluginManager !== undefined ? { pluginManager } : {}),
        ...fromHost,
        close: async () => {
          stopWatching?.();
          try { await pool.close(); } finally { await fromHost?.close?.(); }
        },
      };
    },
    sessionCapabilities:
      sessionCapabilities ??
      (async (ctx) => {
        // The shared caches describe this machine, so only a session running on it reads them.
        const local = !isolatedFromProcess(ctx) && ctx.shared.environment === undefined;
        const wanted = ctx.config.skills;
        const standardSkills = wanted !== false && wanted?.roots === undefined && wanted?.includeDefaultRoots === undefined;
        const skillRegistry = ctx.shared.skillRegistry ??
          (local && standardSkills ? await skills.get(resolve(ctx.workDir), pluginManager?.skillRoots() ?? []) : undefined);
        return defaultCapabilities({ ...ctx, shared: { ...ctx.shared, skillRegistry } }, {
          workspaceMcp: local && workspaceMcp !== undefined ? { pool: workspaceMcp, servers: defaultServers } : undefined,
          maxContextTokens,
          pluginManager,
          hookRuntime,
          hostHooks: hooks,
          connectHookSettings: imported?.connect,
        });
      }),
    // One local scheduler can wake a job even when its session is unloaded.
    extensions: [cronExtension({ persistence: localCronPersistence(join(homeDir, "cron.json")) }), ...(extensions ?? [])],
  };
}

/**
 * A local process owns one harness and calls `sessions.create()` for each conversation.
 * Its `close()` closes those sessions and then the harness scope — the cron timer, the workspace
 * MCP connections and the rotating log handle all live there, so nothing else tears them down.
 */
export async function createLocalHarness<TContext = unknown>(
  options: LocalDeploymentOptions<TContext> = {},
): Promise<Harness<TContext>> {
  const { sessionIdleTimeoutMs: timeout, ...deployment } = options;
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout < 0)) throw new RangeError("Invalid sessionIdleTimeoutMs");
  const assembled = await localHarnessOptions(deployment);
  if (!timeout) return createHarness<TContext>(assembled) as Harness<TContext>;
  const harness: Harness<TContext> = new Harness<TContext>({
    ...assembled,
    infrastructure: async () => {
      const parts = await assembled.infrastructure!();
      const timer = setInterval(() => {
        for (const session of harness.sessions.loaded.values()) {
          if (session.hasCallerBindings) continue;
          void session.tryUnload(timeout).catch(error => parts.logger?.log("warn", "idle unload failed", { sessionId: session.id, error: String(error) }));
        }
      }, Math.min(timeout, 30_000));
      timer.unref();
      return { ...parts, close: async () => { clearInterval(timer); await parts.close?.(); } };
    },
  });
  return harness;
}
