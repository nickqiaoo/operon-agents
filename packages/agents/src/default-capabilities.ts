import {
  BackgroundManager,
  SkillRegistry,
  backgroundCapability,
  compactionCapability,
  goalCapability,
  hookDefsFromConfig,
  planCapability,
  pluginsCapability,
  skillsCapability,
  taskCapability,
  userHooksCapability,
  workflowCapability,
} from "operon-agents-core";
import type { Capability, HookDef, HookEngine, HookRuntime, PluginManager, SessionConfig } from "operon-agents-core";
import type { SessionCapabilityContext } from "./harness-options.ts";
import { isolatedFromProcess, sessionMcpCapability } from "./session-mcp.ts";
import type { SessionMcpSources } from "./session-mcp.ts";

/** What a host adds to the standard bundle. Everything a session decides for itself — its MCP
 *  servers, skills, hooks, credentials, isolation — is read from the context instead. */
export interface DefaultCapabilitiesOptions extends SessionMcpSources {
  /** Compact as if the window were no larger than this. Defaults to the model's own window. */
  readonly maxContextTokens?: number;
  /**
   * Installed-plugin manager, when it is not the harness's own (`shared.pluginManager`). Its
   * skills, MCP servers, shell hooks and session-start skill join this session's. Load it first:
   * it is read here, so each session reflects the plugins installed when it opened.
   */
  readonly pluginManager?: PluginManager;
  /** Hooks that always precede the session's own, even after `session.updateHooks()`. */
  readonly hostHooks?: readonly HookDef[];
  /** Subscribe one engine to trusted settings for its open lifetime. */
  readonly connectHookSettings?: (engine: HookEngine) => () => void;
  readonly hookRuntime?: HookRuntime;
}

/**
 * The standard coding-agent capability bundle for one session: goal, workflow, plan, tasks,
 * skills, background, compaction, MCP, plugins and hooks. Filesystem access is NOT here — it is a
 * tool on the agent (`filesystemTools()`), not a capability; so is AskUserQuestion.
 *
 * `ctx` is what a `sessionCapabilities` factory receives, and the only place the bundle learns
 * about the session: its configuration, the live objects of this open, what the harness shares and
 * the policy it enforces. To build for something else, pass an adjusted copy
 * (`{ ...ctx, config: { ...ctx.config, mcp: false } }`). Call it fresh per session, so goal, plan
 * and task state never leak between them.
 */
export function defaultCapabilities(ctx: SessionCapabilityContext, options: DefaultCapabilitiesOptions = {}): Capability[] {
  const { localTasks, shared } = ctx;
  // Schema-derived types declare mutable arrays. The built-ins only read these values.
  const config = ctx.config as SessionConfig;
  const strict = ctx.policy.strictIsolation === true;
  const plugins = options.pluginManager ?? shared.pluginManager;
  const { skills, registry } = sessionSkills(ctx, plugins);
  const mcp = sessionMcpCapability(ctx, options, plugins?.mcpServerConfigs());
  return [
    goalCapability(),
    workflowCapability(),
    planCapability(),
    taskCapability(),
    ...(skills !== undefined ? [skills] : []),
    backgroundCapability(new BackgroundManager({
      remoteOnly: strict && localTasks === undefined,
      maxRunningTasks: localTasks?.maxRunningTasks ?? (strict ? 16 : undefined),
      cancelRemote: ctx.bindings.subagentExecutor ? ctx.bindings.subagentExecutor.cancel : undefined,
      listRemote: ctx.bindings.subagentExecutor ? ctx.bindings.subagentExecutor.list : undefined,
    })),
    compactionCapability(options.maxContextTokens !== undefined ? { maxContextTokens: options.maxContextTokens } : {}),
    ...(mcp !== undefined ? [mcp] : []),
    // Skills open before this, so by injection time the registry holds the plugins' own.
    ...(plugins !== undefined ? [pluginsCapability(plugins, (_pluginId, name) => registry.getSkill(name)?.content)] : []),
    // Installed even when empty, so the first hook can arrive mid-turn.
    userHooksCapability(hookDefsFromConfig(config.hooks ?? []), options.hookRuntime, {
      host: options.hostHooks, plugins: plugins?.hookDefs(), connectSettings: options.connectHookSettings,
    }),
  ];
}

/** The skills this session sees, and the registry they are loaded into (which renders a plugin's
 *  session-start skill). */
function sessionSkills(ctx: SessionCapabilityContext, plugins: PluginManager | undefined): { readonly skills?: Capability; readonly registry: SkillRegistry } {
  const strict = ctx.policy.strictIsolation === true;
  const configured = ctx.config.skills;
  const own = configured !== false && (configured?.roots !== undefined || configured?.includeDefaultRoots !== undefined) ? configured : undefined;
  // The process-wide catalog was scanned through the harness's environment, for its default roots.
  const catalog = own !== undefined || isolatedFromProcess(ctx) ? undefined : ctx.shared.skillRegistry;
  const registry = catalog ?? new SkillRegistry();
  if (configured === false || (strict && own?.roots === undefined && own?.includeDefaultRoots !== true)) return { registry };
  if (catalog !== undefined) return { registry, skills: skillsCapability({ registry, scan: false }) };
  return {
    registry,
    skills: skillsCapability({
      registry,
      roots: [...(own?.roots ?? []).map((path) => ({ path, source: "project" as const })), ...(plugins?.skillRoots() ?? [])],
      // Plugin directories add to the default roots: installing one must not hide local skills.
      includeDefaultRoots: own?.includeDefaultRoots ?? !strict,
    }),
  };
}
