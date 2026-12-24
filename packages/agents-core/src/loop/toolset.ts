/**
 * Per-turn toolset assembly. Builds the active agent's tool list (own tools ∪ capability tools ∪
 * handoff tools ∪ subagent-spawning tools) and the `SubagentSpawner` seam those spawn tools share.
 * `runAgent` is injected: `AgentRun` builds this toolset every turn, so importing it here would
 * close a value-level cycle.
 */
import type { Tool } from "../tool/types.ts";
import type { ChatModel } from "../llm/define-model.ts";
import type { ToolSchema } from "../protocol/index.ts";
import { awayTools, heldTools } from "./pinned-tools.ts";
import type { Agent } from "../agent/agent.ts";
import type { SubagentInfo } from "../agent/profiles.ts";
import { buildWorkflowTool } from "../agent/workflow/tool.ts";
import { buildSubagentTool, buildAgentTool, buildAgentSendTool } from "../agent/subagent-tools.ts";
import { buildSearchTool } from "../tool/search/search-tool.ts";
import { findAgentByName } from "../agent/graph.ts";
import { deriveChild, emitRunEvent, buildFrameEnvironments, createRunContext } from "../agent/run-support.ts";
import { withTargetParameter } from "../tool/environment-target.ts";
import type { RunState, SubagentSpawner } from "../agent/runner.ts";
import { toolSource } from "../capabilities/tool-provider.ts";
import { DEFAULT_ADDRESS } from "../store/index.ts";

/** What a spawner runs child agents through (starts an `AgentRun`, injected). */
export type RunAgentFn<TContext> = SubagentSpawner<TContext>["run"];

/**
 * The execution registry stays complete so a newly loaded schema can become
 * callable on the next step without rebuilding capability connections. The
 * deferred-name set controls only the model-facing projection.
 */
export interface RunToolset {
  readonly tools: readonly Tool[];
  readonly deferredToolNames: ReadonlySet<string>;
  readonly deferEnabled: boolean;
  /** Deferred tools that are away for now, with the reason (`ToolCatalogSnapshot.away`). */
  readonly away?: ReadonlyMap<string, string>;
  /** What `Agent` and `Workflow` can start, when one of them is offered (`announceAgentTypes`). */
  readonly agentTypes?: readonly SubagentInfo[];
}

export async function buildRunTools<TContext>(
  active: Agent<TContext>,
  state: RunState<TContext>,
  runAgent: RunAgentFn<TContext>,
  model: ChatModel,
  /** The definitions this conversation's requests already carry. */
  sent: readonly ToolSchema[] = [],
  /** Source names of the deferred tools this conversation was offered. */
  known: Iterable<string> = [],
): Promise<RunToolset> {
  // Capability (MCP) tools are the deferred-loading candidates. When the agent
  // opts in, they stay executable but are omitted from the model-facing schema
  // projection until a SearchTool result adds their names to the transcript.
  // A disabled tool is not even a deferred-loading candidate: SearchTool must not turn it up.
  const disabled = new Set(state.run.disabledTools ?? []);
  const rawCapTools = (await state.run.capabilities.listTools()).filter((tool) => !disabled.has(tool.schema.name));
  // A tagged (dynamically contributed) tool loses a name clash and says so; untagged tools are
  // trusted contributors and keep theirs. Between two tagged claimants the first one survives,
  // so a clash never makes the name vanish entirely. See `tagToolSource`.
  const untaggedNames = new Set(
    [...active.tools, ...rawCapTools.filter((tool) => toolSource(tool) === undefined)].map((tool) => tool.schema.name),
  );
  const claimed = new Set<string>();
  const capTools = rawCapTools.filter((tool) => {
    const source = toolSource(tool);
    if (source === undefined) return true;
    const name = tool.schema.name;
    if (!untaggedNames.has(name) && !claimed.has(name)) {
      claimed.add(name);
      return true;
    }
    emitRunEvent(state, {
      type: "warning",
      message: `Tool provider "${source}" tool "${name}" collides with an existing tool and was omitted.`,
    });
    return false;
  });
  const deferEnabled = active.deferTools !== false && model.supportsDeferredTools;
  const deferredToolNames = new Set(deferEnabled ? capTools.map((tool) => tool.schema.name) : []);
  const tools: Tool[] = [...active.tools, ...capTools];
  const whyMissing = (name: string) => state.run.capabilities.whyMissing(name);
  // A model that defers these tools never had them in its tool list: it is told instead.
  const away = deferEnabled ? await awayTools(known, tools, whyMissing) : undefined;
  if (!deferEnabled) tools.push(...await heldTools(sent, tools, whyMissing));
  // Expose SearchTool to filters. Its final catalog is built after filtering and compaction.
  if (deferEnabled) tools.push(buildSearchTool([]));
  for (const h of active.handoffs) tools.push(h.asTool());
  // Subagent types come from the agent's static `subagents` plus any runtime provider
  // (e.g. profile-loaded agents). The unified "Agent" tool spawns/resumes by type.
  if (state.run.execution.subagents === "disabled") return finish(state, tools, deferredToolNames, deferEnabled, away);
  const providerAgents = state.run.subagentProvider !== undefined ? [...(await state.run.subagentProvider.list())] : [];
  if (active.subagents.length === 0 && providerAgents.length === 0) {
    return finish(state, tools, deferredToolNames, deferEnabled, away);
  }
  // One spawner (the engine seam) shared by every subagent-spawning tool: the static
  // `agent_<name>` tools, the unified `Agent` tool, and `Workflow`.
  const spawner = makeSpawner(active, state, providerAgents, runAgent);
  for (const sub of active.subagents) tools.push(buildSubagentTool(sub, spawner, state));
  const spawnTools = new Set<string>();
  if (!tools.some((tool) => tool.schema.name === "Agent")) {
    spawnTools.add("Agent");
    tools.push(buildAgentTool(spawner, state));
    if (state.run.execution.backgroundAgents && (!state.run.subagentExecutor || state.run.subagentExecutor.send)
      && !tools.some(tool => tool.schema.name === "AgentSend")) tools.push(buildAgentSendTool(active.name, state));
  }
  // `workflowTool: false` withholds only this one — subagents and the `Agent`
  // tool above stay, for a host that brings its own workflow orchestration.
  if ((state.run.subagentExecutor ? state.run.workflowTool === true : state.run.workflowTool !== false) && !tools.some((tool) => tool.schema.name === "Workflow")) {
    spawnTools.add("Workflow");
    tools.push(buildWorkflowTool(spawner, state));
  }
  const toolset = finish(state, tools, deferredToolNames, deferEnabled, away);
  const offered = toolset.tools.some((tool) => spawnTools.has(tool.schema.name));
  return offered ? { ...toolset, agentTypes: spawner.available } : toolset;
}

/**
 * Last stop before the turn: drop the run's disabled tools, then let capabilities narrow the
 * complete registry (the extension runtime's `setActiveTools` rides this). Filtering happens AFTER
 * assembly so it sees handoff and subagent tools too, and the deferred-name set is pruned to
 * whatever survived. What is dropped here is gone for the turn: not in the request, not in what a
 * program can call, not executable. An away tool is put to the same test, so that one the host
 * took out is not reported as away.
 */
function finish<TContext>(
  state: RunState<TContext>,
  present: readonly Tool[],
  deferredToolNames: ReadonlySet<string>,
  deferEnabled: boolean,
  away: ReadonlyMap<string, string> = new Map(),
): RunToolset {
  const taken = new Set(present.map((tool) => tool.schema.name));
  const absent = new Map([...away].filter(([name]) => !taken.has(name)));
  const assembled = absent.size > 0 ? [...present, ...[...absent].map(([name, reason]) => standIn(name, reason))] : present;
  const disabled = state.run.disabledTools?.length ? new Set(state.run.disabledTools) : undefined;
  const tools = disabled ? assembled.filter((tool) => !disabled.has(tool.schema.name)) : assembled;
  const narrowed = state.run.capabilities.applyToolFilters(tools, {
    address: state.address,
    isRootAgent: state.address === DEFAULT_ADDRESS,
  });
  const allowed = narrowed.some(t => t.forExecution)
    ? narrowed.flatMap(t => t.forExecution ? t.forExecution(state.run.execution) ?? [] : t)
    : narrowed;
  const filtered = withEnvironmentTargets(state, allowed);
  const enabled = deferEnabled && filtered.some((tool) => tool.schema.name === "SearchTool");
  if (filtered === present) return { tools, deferredToolNames, deferEnabled: enabled };
  const surviving = new Set(filtered.map((tool) => tool.schema.name));
  return {
    tools: absent.size > 0 ? filtered.filter((tool) => !absent.has(tool.schema.name)) : filtered,
    away: new Map([...absent].filter(([name]) => surviving.has(name))),
    deferredToolNames: new Set(enabled ? [...deferredToolNames].filter((name) => surviving.has(name)) : []),
    deferEnabled: enabled,
  };
}

/** Goes through the filters in place of a tool that is away, and no further. */
function standIn(name: string, reason: string): Tool {
  return {
    schema: { name, description: "", parameters: { type: "object", properties: {} } },
    resolve: async () => { throw new Error(reason); },
  };
}

/** Run frames already warned about a tool that cannot take `target` (once per frame and tool). */
const targetConflictWarned = new WeakMap<object, Set<string>>();

/**
 * In a frame that reaches several environments, every environment-scoped tool takes `target`.
 * Returns `tools` itself (same array) when nothing changes — the single-environment case.
 */
function withEnvironmentTargets<TContext>(state: RunState<TContext>, tools: readonly Tool[]): readonly Tool[] {
  const frame = buildFrameEnvironments(state);
  if (frame === undefined) return tools;
  let changed = false;
  const out = tools.map((tool) => {
    const outcome = withTargetParameter(tool, frame);
    if (outcome.kind === "unchanged") return tool;
    changed = true;
    if (outcome.kind === "conflict" && frame.reachable.size > 1) {
      const warned = targetConflictWarned.get(state) ?? new Set<string>();
      targetConflictWarned.set(state, warned);
      if (!warned.has(tool.schema.name)) {
        warned.add(tool.schema.name);
        emitRunEvent(state, {
          type: "warning",
          message: `Tool "${tool.schema.name}" is environment-scoped but its parameters cannot take "target" (it already has one, or is not an object schema); it runs on "${frame.home}" only.`,
        });
      }
    }
    return outcome.tool;
  });
  return changed ? out : tools;
}

/**
 * Build the `SubagentSpawner` for `active`: the available types (static subagents ∪
 * provider agents), their resolver, and the engine handles (`derive` = fork a child
 * runtime, `run` = the loop). This is what lets a tool run an agent without reaching
 * into the Runner.
 */
/** Run frames already warned about provider agents shadowed by static subagents — the
 *  toolset is rebuilt every turn, so without this the same warning would repeat per turn. */
const shadowWarned = new WeakSet<object>();

function makeSpawner<TContext>(
  active: Agent<TContext>,
  parent: RunState<TContext>,
  providerAgents: readonly SubagentInfo[],
  runAgent: RunAgentFn<TContext>,
): SubagentSpawner<TContext> {
  const subagents = active.subagents;
  // Available types = static subagents ∪ provider (profile) agents; static wins on name clash.
  const shadowed = providerAgents.filter((p) => subagents.some((sub) => sub.name === p.name));
  if (shadowed.length > 0 && !shadowWarned.has(parent)) {
    shadowWarned.add(parent);
    // Silent dedupe reads as "my profile agent just doesn't load" — say who won and why.
    emitRunEvent(parent, {
      type: "warning",
      message: `Runtime-provided subagent type(s) ${shadowed.map((p) => `"${p.name}"`).join(", ")} are shadowed by agent "${active.name}"'s static subagents of the same name; the static definitions win.`,
    });
  }
  const available: SubagentInfo[] = [
    ...subagents.map((sub) => ({ name: sub.name, description: sub.handoffDescription })),
    ...providerAgents.filter((p) => !subagents.some((sub) => sub.name === p.name)),
  ];
  const defaultType = available.find((a) => a.name === "coder")?.name ?? available[0]?.name ?? subagents[0]?.name ?? "";
  return {
    available,
    defaultType,
    parentName: active.name,
    // Resolve a type to an Agent: prefer the static graph, then the runtime provider.
    resolve: async (type) =>
      subagents.find((sub) => sub.name === type) ?? (await parent.run.subagentProvider?.get(type)),
    resolveInGraph: (root, key) => findAgentByName(root, key),
    derive: (opts) => deriveChild(parent, opts, active),
    run: runAgent,
    createRunContext: (childState) => createRunContext(childState),
  };
}
