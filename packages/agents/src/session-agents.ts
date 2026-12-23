import {
  Agent, DEFAULT_AGENT_PROFILES, DEFAULT_AGENT_PROFILE_NAME, DEFAULT_SUBAGENT_NAMES, askUserQuestionTool,
  buildAgentFromProfile, filesystemTools, findAgentByName, profileSubagentProvider,
  type ChatModel, type ResolvedAgentProfile, type RunOptions, type SessionConfig, type SessionPolicy,
  type SubagentProvider, type Tool,
} from "operon-agents-core";
import { HarnessConfigError } from "./errors.ts";
import type { HarnessOptions, SessionBindings } from "./harness-options.ts";

type ResolveModel = (modelId: string) => ChatModel | Promise<ChatModel>;

export type SessionRunOverrides<TContext> = Pick<RunOptions<TContext>, "maxTurns" | "subagentExecutor" | "subagentProvider" | "workflowTool" | "maxConcurrentSubagents" | "disabledTools">;

const DEFAULT_AGENT_ONLY_OPTIONS = ["modelSettings", "tools", "extraTools", "appendSystemPrompt", "maxStepsPerTurn"] as const;

/** These options shape the default agent. Given alongside a complete `agent`, they could only be ignored. */
export function assertNoDefaultAgentOptions(options: { readonly [K in (typeof DEFAULT_AGENT_ONLY_OPTIONS)[number]]?: unknown }, agentGivenAt: string): void {
  const conflicting = DEFAULT_AGENT_ONLY_OPTIONS.filter((name) => options[name] !== undefined);
  if (conflicting.length === 0) return;
  throw new HarnessConfigError(`${conflicting.join(", ")} only apply to the default agent, but ${agentGivenAt} sets \`agent\`. Set them on that agent instead.`);
}

/** What a session's configuration and bindings say about its agent, names already resolved. */
export interface AgentSelection<TContext> {
  /** A complete agent; absent, the session runs the default one. */
  readonly given?: Agent<TContext>;
  /** The default agent's tools, when the session names its own. */
  readonly tools?: readonly Tool[];
}

/** The agents, tools and subagents a harness registers, and how one session draws on them. */
export class SessionAgents<TContext> {
  private readonly options: HarnessOptions<TContext>;
  private readonly defaults: SessionConfig;
  private readonly policy: SessionPolicy;
  private readonly resolveModel: ResolveModel;
  private readonly agents: Readonly<Record<string, Agent<TContext>>>;
  private readonly tools: readonly Tool[];
  /** Concrete tools the default profile's tool NAMES resolve against (keyed by schema name). */
  private readonly palette: Readonly<Record<string, Tool>>;
  private readonly subagents: SubagentProvider<TContext>;

  constructor(options: HarnessOptions<TContext>, defaults: SessionConfig, policy: SessionPolicy, resolveModel: ResolveModel) {
    this.options = options;
    this.defaults = defaults;
    this.policy = policy;
    this.resolveModel = resolveModel;
    this.agents = options.registry?.agents ?? {};
    this.tools = options.registry?.tools ?? [...filesystemTools(), askUserQuestionTool];
    this.palette = paletteOf(this.tools);
    this.subagents = defaultSubagentProvider<TContext>(this.tools, resolveModel, options.extraSubagentProfiles);
  }

  /** Resolve names against what is registered here; an object given directly wins. Refuses, before
   *  anything is connected, a name nobody registered and options a complete agent would ignore. */
  select(id: string, config: SessionConfig, bindings: SessionBindings<TContext>): AgentSelection<TContext> {
    const named = config.agent !== undefined ? this.agents[config.agent] : undefined;
    if (config.agent !== undefined && bindings.agent === undefined && named === undefined) {
      throw new HarnessConfigError(`session "${id}" names the agent "${config.agent}", which is not registered on this harness (registry.agents has ${Object.keys(this.agents).join(", ") || "none"})`);
    }
    const given = bindings.agent ?? named;
    if (given !== undefined) {
      assertNoDefaultAgentOptions({
        modelSettings: config.modelSettings, tools: bindings.tools ?? config.tools, extraTools: bindings.extraTools,
        appendSystemPrompt: config.appendSystemPrompt, maxStepsPerTurn: config.limits?.maxStepsPerTurn,
      }, "this session");
    }
    return { given, tools: bindings.tools ?? (config.tools !== undefined ? this.toolsNamed(id, config.tools) : undefined) };
  }

  /** The agent a session runs and the settings every run on it carries. */
  async build(
    selection: AgentSelection<TContext>, config: SessionConfig, bindings: SessionBindings<TContext>, fileless: boolean,
  ): Promise<{ readonly agent: Agent<TContext>; readonly runOverrides: SessionRunOverrides<TContext> }> {
    // Without a filesystem the builtin file tools could only fail.
    const tools = selection.tools ?? (fileless && this.options.registry?.tools === undefined ? [askUserQuestionTool] : undefined);
    const runOverrides = this.runOverrides(config, bindings, tools);
    let agent = selection.given ?? await this.defaultAgent(config, tools, bindings.extraTools);
    if (runOverrides.subagentExecutor) {
      for (const edge of runOverrides.subagentExecutor.route ?? []) {
        const parent = agent.name === edge.parent ? agent : findAgentByName(agent, edge.parent);
        if (!parent) throw new HarnessConfigError("Missing delegating agent " + edge.parent);
        const child = parent.subagents.find((sub) => sub.name === edge.type) ?? await runOverrides.subagentProvider?.get(edge.type);
        if (!child) throw new HarnessConfigError("Subagent unavailable on this worker: " + edge.type);
        agent = child.model || !parent.model ? child : new Agent({ ...child, model: parent.model });
      }
    }
    return { agent, runOverrides };
  }

  /**
   * The builtin `agent` profile rendered as an Agent: its tool names resolved against the palette,
   * its model the harness default (the profile declares none; one the session names is applied on
   * the session itself, like `setModel`). Capability tools (goal, plan, …) join at runtime.
   *
   * Built fresh per session. Runtime-specific prompt data is not captured here: `instructions`
   * resolves the current frame's environment + cwd through the Session cache, so root, subagent and
   * worktree prompts stay isolated without coupling Agent lifetime to environment lifetime.
   */
  private defaultAgent(config: SessionConfig, tools: readonly Tool[] | undefined, extraTools: readonly Tool[] | undefined): Promise<Agent<TContext>> {
    const steps = config.limits?.maxStepsPerTurn;
    return buildAgentFromProfile<TContext>(DEFAULT_AGENT_PROFILES[DEFAULT_AGENT_PROFILE_NAME]!, {
      tools: tools === undefined ? this.palette : paletteOf(tools),
      ...(extraTools !== undefined && extraTools.length > 0 ? { extraTools } : {}),
      ...(this.defaults.model !== undefined ? { model: this.defaults.model } : {}),
      ...(config.appendSystemPrompt !== undefined ? { roleAdditional: config.appendSystemPrompt } : {}),
      ...(steps !== undefined ? { maxStepsPerTurn: steps } : {}),
      ...(config.modelSettings !== undefined ? { modelSettings: config.modelSettings } : {}),
      resolveModel: this.resolveModel,
    });
  }

  /**
   * The Agent/Workflow tools only appear when a run has subagents to spawn. The fleet defaults to
   * the builtin coder/explore/plan profiles so orchestration works out of the box; an explicit
   * provider overrides it, and `subagents: false` (or a `null` provider) opts out, hiding those tools.
   */
  private subagentProvider(config: SessionConfig, bindings: SessionBindings<TContext>, tools: readonly Tool[] | undefined): SubagentProvider<TContext> | null {
    if (config.subagents === false) return null;
    if (bindings.subagentProvider !== undefined) return bindings.subagentProvider;
    if (tools === undefined && bindings.extraSubagentProfiles === undefined) return this.subagents;
    return defaultSubagentProvider<TContext>(tools ?? this.tools, this.resolveModel, bindings.extraSubagentProfiles ?? this.options.extraSubagentProfiles);
  }

  private runOverrides(config: SessionConfig, bindings: SessionBindings<TContext>, tools: readonly Tool[] | undefined): SessionRunOverrides<TContext> {
    const maxTurns = config.limits?.maxTurns;
    const subagents = config.subagents === false ? undefined : config.subagents;
    return {
      subagentExecutor: bindings.subagentExecutor ?? (this.policy.strictIsolation && !this.options.localTasks ? false : undefined),
      subagentProvider: this.subagentProvider(config, bindings, tools),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      ...(subagents?.workflowTool !== undefined ? { workflowTool: subagents.workflowTool } : {}),
      ...(subagents?.maxConcurrent !== undefined ? { maxConcurrentSubagents: subagents.maxConcurrent } : {}),
      ...(config.disabledTools !== undefined ? { disabledTools: config.disabledTools } : {}),
    };
  }

  private toolsNamed(id: string, names: readonly string[]): readonly Tool[] {
    const unknown = names.filter((name) => this.palette[name] === undefined);
    if (unknown.length > 0) {
      throw new HarnessConfigError(`session "${id}" names tool${unknown.length > 1 ? "s" : ""} ${unknown.map((name) => `"${name}"`).join(", ")}, not registered on this harness (registry.tools has ${Object.keys(this.palette).join(", ") || "none"})`);
    }
    return names.map((name) => this.palette[name]!);
  }
}

function paletteOf(tools: readonly Tool[]): Readonly<Record<string, Tool>> {
  return Object.fromEntries(tools.map((tool) => [tool.schema.name, tool]));
}

/**
 * The builtin subagents (`coder` / `explore` / `plan`) the `Agent` and `Workflow` tools spawn by
 * default. The profiles declare no model, so each subagent inherits the session's model; their tool
 * names resolve against the default agent's toolset (sharing read/write/edit/grep/glob/bash).
 * Deployment-supplied profiles (disk locally, external on a server) extend the fleet.
 */
function defaultSubagentProvider<TContext>(tools: readonly Tool[], resolveModel: ResolveModel, extraProfiles: Record<string, ResolvedAgentProfile> = {}): SubagentProvider<TContext> {
  return profileSubagentProvider<TContext>({ ...DEFAULT_AGENT_PROFILES, ...extraProfiles }, {
    only: [...new Set([...DEFAULT_SUBAGENT_NAMES, ...Object.keys(extraProfiles)])],
    tools: { ...paletteOf(tools) },
    resolveModel,
  });
}
