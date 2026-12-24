/**
 * The subagent-spawning tools. All three (`agent_<name>`, the unified `Agent`, and `Workflow`)
 * share the same seam: the `SubagentSpawner` (resolve/derive/run/createRunContext) + the parent `RunState`.
 *
 * They run a sub-agent by forking a child frame (`spawner.derive`) and calling `spawner.run`
 * (which starts an `AgentRun`). Only TYPES are imported from `./runner.ts`, so there is no value-level
 * import cycle (mirrors `workflow/tool.ts`).
 */
import { SUBAGENT_WAIT } from "./subagent-executor.ts";
import type { SubagentRequest, SubagentCompletion, SubagentExecutor } from "./subagent-executor.ts";
import { z } from "zod";
import type { AssistantMessage, Message, Usage } from "../protocol/index.ts";
import { ConversationContext } from "../conversation/context.ts";
import { historyChangeEmitter } from "./run-support.ts";
import { ToolInterruptionSignal, findAnchoredAssistant, getInterruptionState } from "../conversation/interruption.ts";
import type { InterruptionExecution, InterruptionFrame } from "../conversation/interruption.ts";
import { defineTool } from "../tool/define.ts";
import { ToolAccesses } from "../tool/access.ts";
import type { Tool, ToolResult, ToolRunContext } from "../tool/types.ts";
import type { Environment } from "../tool/environment.ts";
import { joinAddress } from "../events/index.ts";
import { AgentBackgroundTask } from "../capabilities/background/agent-task.ts";
import type { Agent } from "./agent.ts";
import { isGuardrailTripwireError, runInputGuardrails } from "./guardrail.ts";
import { toFunctionToolName } from "./handoff.ts";
import { SUBAGENT_META, invalidAgentName, newAgentId, readSubagentMeta } from "./subagent.ts";
import type { AgentSpawnDetails, SubagentMeta, SubagentStatus } from "./subagent.ts";
import type { RunResult, RunState, RunStatus, SubagentSpawner } from "./runner.ts";
import { getSpawnLimiter } from "./concurrency.ts";

/**
 * The `agent_<name>` tool for a STATIC sub-agent on the active agent's graph. A thin
 * delegation: seed the sub-agent with the prompt, run it to completion in its own shard,
 * fold its usage back into the parent, and return its final text.
 */
export function buildSubagentTool<TContext>(
  sub: Agent<TContext>,
  spawner: SubagentSpawner<TContext>,
  parent: RunState<TContext>,
): Tool {
  const toolName = `agent_${toFunctionToolName(sub.name)}`;
  return defineTool({
    name: toolName,
    description: sub.handoffDescription ?? `Delegate a sub-task to the ${sub.name} sub-agent and return its result.`,
    parameters: z.object({ input: z.string().describe(`The task or prompt for the ${sub.name} sub-agent.`) }),
    resolve: (args) => ({
      approvalRule: toolName,
      // Conservative: a sub-agent can do anything, so serialize it against everything.
      accesses: ToolAccesses.all(),
      // Delegation is control flow — the sub-agent's OWN tools are permission-checked.
      controlFlow: true,
      display: { title: `Sub-agent: ${sub.name}`, detail: args.input },
      run: async (ctx) => {
        if (parent.run.subagentExecutor) return dispatchChild(parent, parent.run.subagentExecutor, ctx, {
          parent: spawner.parentName!, type: sub.name, prompt: args.input, background: false,
        }, true);
        const continuation = childContinuation(parent, ctx.toolCallId);
        if (continuation) {
          const result = await resumeInterruptedChild(sub, continuation, spawner, parent, ctx.toolCallId, ctx.signal);
          settleChild(parent, result, continuation.execution);
          return subagentResult(sub.name, result.output, result.usage, result.status, continuation.agentInstanceId);
        }
        // Per-instance shard, same scheme as the unified Agent tool. A fixed
        // `<parent>/<sub.name>` address would make repeated calls to the same static
        // sub-agent append their seeds to one shared shard — live runs look fine (each
        // seeds a fresh in-memory context) but replay/interruption-resume would reduce
        // the mixed log into one polluted transcript.
        const agentId = newAgentId(sub.name);
        const address = joinAddress(parent.address, agentId);
        // Meta record (as the Agent tool writes at spawn) so the shard is resumable by id.
        if (parent.run.store !== undefined) {
          await parent.run.store.appendRecord({
            address,
            type: "custom",
            name: SUBAGENT_META,
            data: {
              agentId,
              type: sub.name,
              background: false,
              parentAddress: parent.address,
              parentAgent: spawner.parentName,
              parentToolCallId: ctx.toolCallId,
            } satisfies SubagentMeta,
          });
        }
        const result = await runChild(sub, spawner, parent, {
          address,
          agentInstanceId: agentId,
          prompt: args.input,
          signal: ctx.signal,
          parentToolCallId: ctx.toolCallId,
        });
        settleChild(parent, result);
        return subagentResult(sub.name, result.output, result.usage, result.status, agentId);
      },
    }),
  });
}

/**
 * Build the `agent_<name>` tool's result from a finished child run. Unlike `spawnResult`
 * (the unified `Agent` tool's registry row, which never sets `isError`), this is the ONLY
 * result the parent model sees for this delegation — so an abnormal terminal status (the
 * child errored or was aborted) must set `isError`, or the parent reads a failed/empty
 * child run as a normal success.
 */
function subagentResult(name: string, output: string, usage: Usage, status: RunStatus, agentId?: string): ToolResult {
  const isError = status === "error" || status === "aborted";
  const text = status === "completed" ? output : [`status: ${status}`, "", output].join("\n");
  return {
    content: [{ type: "text", text }],
    details: { agent: name, usage, status, ...(agentId !== undefined ? { agentId } : {}) },
    ...(isError ? { isError } : {}),
  };
}

/**
 * The unified `Agent` tool: spawn (or resume) a sub-agent BY TYPE, optionally in the
 * background. Types come from the active agent's static `subagents` ∪ the runtime provider,
 * surfaced through the `spawner`.
 */
export function buildAgentTool<TContext>(
  spawner: SubagentSpawner<TContext>,
  parent: RunState<TContext>,
): Tool {
  const defaultName = spawner.defaultType;
  const backgroundAvailable = parent.run.execution.backgroundAgents;
  const backgroundNote = parent.run.subagentExecutor
    ? backgroundAvailable ? "Set run_in_background=true for a detached task. Its final answer will arrive automatically." : "Only foreground delegation is available."
    : backgroundAvailable
    ? "When run_in_background=true, the subagent runs detached from this turn. Its completion notice arrives automatically — between your tool calls if you are still working — and carries its final answer in <result>. You do not need to poll or sleep, and there is no tool to fetch the result early. Continue with other work. Never fabricate or predict what the result will say."
    : "Only foreground delegation is available.";
  const description = [
    "Launch a subagent to handle a task. The subagent has its own conversation and execution history.",
    "",
    "Writing the prompt:",
    "- The subagent starts with zero context — it has not seen this conversation. Brief it like a colleague who just walked into the room: state the goal, list what you already know, hand over the specifics.",
    "- Lookups (read this file, run that test): put the exact path or command in the prompt — the subagent should not have to search for what you already know.",
    "- Investigations (figure out X, find why Y): give the question, not prescribed steps — fixed steps become dead weight when the premise is wrong.",
    "- Do not delegate understanding: if the task hinges on a file path or line number, find it yourself first and write it into the prompt.",
    "",
    "Usage notes:",
    "- Pass `name` when you will refer to this subagent later — resuming it, or naming it to a teammate. `name` becomes its agent id, so Agent(resume=\"dba\") beats resuming an opaque generated id. Names must be unique within this session.",
    "- When the task continues earlier work a subagent already did, prefer resuming it (pass its agent_id via resume) over spawning a fresh instance — the resumed agent keeps its prior context. Requires a durable session store.",
    "- A subagent's result is only visible to you, not the user. When the user needs to see what a subagent produced, summarize the relevant parts yourself.",
    parent.run.subagentExecutor ? "- Resume an agent that timed out to continue the same conversation." : "- Subagents use a fixed 30-minute timeout. If one times out, resume the same agent instead of starting over.",
    "- Skip delegation for trivial work you can do directly in a step or two — delegation has a context-handoff cost that only pays off on substantial tasks.",
    "",
    backgroundNote,
    "",
    "The available agent types (pass via subagent_type) are listed in system reminders in this conversation.",
  ].join("\n");

  const input = z.preprocess(
    (raw) => {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
      const record = raw as Record<string, unknown>;
      if (!backgroundAvailable && record.run_in_background === true) {
        throw new Error(!parent.run.store ? "Background Agent execution requires a durable session store." : "Background delegation is unavailable.");
      }
      if (typeof record["subagent_type"] === "string" && record["subagent_type"].length > 0) return raw;
      if (typeof record["resume"] === "string" && record["resume"].trim().length > 0) return raw;
      return { ...record, subagent_type: defaultName };
    },
    z.object({
      prompt: z.string().describe("Full task prompt for the subagent."),
      description: z.string().describe("Short task description (3-5 words) for UI display."),
      name: z
        .string()
        .optional()
        .describe(
          "Name this subagent, e.g. \"dba\". Becomes its agent id — what you pass to resume, and what teammates address it by. Letters, digits, _ and - only; must be unused in this session. Omit for a generated id.",
        ),
      subagent_type: z.string().optional().describe("One of the available agent types. Defaults to coder when available, otherwise the first available subagent."),
      resume: z.string().optional().describe("Agent ID (returned by a prior spawn) to continue that subagent with a new prompt."),
      ...(backgroundAvailable && { run_in_background: z.boolean().optional().describe("If true, return immediately without waiting for completion.") }),
    }),
  );

  return defineTool({
    name: "Agent",
    // In a multi-environment session `target` sends the subagent to another environment: it
    // runs there as its home (prompt, cwd, AGENTS.md, and every call without a target).
    environmentScoped: true,
    description,
    parameters: input,
    resolve: (args) => {
      const requested = args.subagent_type ?? defaultName;
      return {
        approvalRule: "Agent",
        // The Agent call itself touches nothing directly — the spawned subagent runs its own
        // tools, each declaring its own accesses and going through its own approval. Declare
        // none() so delegation isn't gated as a mutator (the subagent enforces plan-mode /
        // permissions on its side).
        accesses: ToolAccesses.none(),
        controlFlow: true,
        display: {
          title: args.run_in_background === true ? `Background sub-agent: ${requested}` : `Sub-agent: ${requested}`,
          detail: args.description,
        },
        run: async (ctx): Promise<ToolResult> => {
          const continuation = childContinuation(parent, ctx.toolCallId);
          if (continuation) {
            if (parent.run.store === undefined) {
              return errResult("Agent interruption resume requires a durable session store; none is configured.");
            }
            const meta = await readSubagentMeta(parent.run.store, continuation.address);
            if (!meta) return errResult(`Cannot resume interrupted agent "${continuation.agentInstanceId}": subagent metadata is missing.`);
            const root = await spawner.resolve(meta.type);
            if (!root) return errResult(`Cannot resume interrupted agent: type "${meta.type}" is not available here.`);
            const home = recordedChildEnvironment(parent, meta);
            if ("error" in home) return errResult(home.error);
            const deadline = createDeadline(ctx.signal, AGENT_TIMEOUT_MS);
            let result: RunResult;
            try {
              result = await resumeInterruptedChild(root, continuation, spawner, parent, ctx.toolCallId, deadline.signal, home.placement);
            } finally {
              deadline.clear();
            }
            settleChild(parent, result, continuation.execution);
            if (deadline.timedOut()) return timeoutResult(root.name, continuation.agentInstanceId);
            return spawnResult(root.name, continuation.agentInstanceId, "completed", result.output, result.usage, settleStatus(result.status));
          }

          const resumeId = args.resume?.trim();
          if (resumeId !== undefined && resumeId.length > 0 && args.subagent_type !== undefined && args.subagent_type.length > 0) {
            return errResult("Cannot set subagent_type when resuming an existing agent. Resume by agent id only.");
          }
          if (resumeId !== undefined && resumeId.length > 0 && args.name !== undefined && args.name.trim().length > 0) {
            return errResult("Cannot set name when resuming an existing agent — it already has one. Resume by agent id only.");
          }

          if (parent.run.subagentExecutor) {
            const name = args.name?.trim();
            const reason = name && invalidAgentName(name);
            if (reason) return errResult(reason);
            if (requestedChildEnvironment(parent, ctx)) return errResult("A scheduled agent must use the session environment.");
            if (!resumeId && !spawner.available.some(a => a.name === requested)) return errResult("Unknown agent type: " + requested);
            return dispatchChild(parent, parent.run.subagentExecutor, ctx, {
              parent: spawner.parentName!, prompt: args.prompt, description: args.description,
              ...(resumeId ? { resume: resumeId } : { type: requested, ...(name ? { name } : {}) }),
              background: args.run_in_background === true,
            }, false);
          }

          const child = resumeId !== undefined && resumeId.length > 0
            ? await resumedChild(spawner, parent, ctx, resumeId)
            : await freshChild(spawner, parent, ctx, requested, args.name?.trim());
          if ("error" in child) return errResult(child.error);
          const { sub, agentId, placement, continues } = child;
          const address = joinAddress(parent.address, agentId);
          const background = args.run_in_background === true;
          if (background && parent.run.store === undefined) {
            return errResult("Background Agent execution requires a durable session store because the result lives in the subagent's conversation shard.");
          }

          const runSubagent = (signal: AbortSignal): Promise<RunResult> =>
            runChild(sub, spawner, parent, {
              address,
              agentInstanceId: agentId,
              prompt: args.prompt,
              parentToolCallId: ctx.toolCallId,
              signal,
              continues,
              ...(placement !== undefined ? { placement } : {}),
            });

          let timedOut = false;
          const start = async (attached: () => boolean): Promise<RunResult> => {
            // Record the subagent's identity in its OWN shard so resume can recover its type by
            // id without folding the parent conversation.
            // `custom` entries are audit-only — never replayed into history — so this stays out
            // of the run's context. Foreground subagents get one too: they are plain tool calls,
            // but their shard is still resumable by id. A resumed one already has its record.
            if (parent.run.store !== undefined && !continues) {
              await parent.run.store.appendRecord({
                address,
                type: "custom",
                name: SUBAGENT_META,
                data: {
                  agentId,
                  type: sub.name,
                  description: args.description,
                  background,
                  parentAddress: parent.address,
                  parentAgent: spawner.parentName,
                  parentToolCallId: ctx.toolCallId,
                  ...(placement !== undefined ? { environment: placement.homeEnvironment } : {}),
                } satisfies SubagentMeta,
              });
            }
            ctx.signal.throwIfAborted();
            if (background) return runSubagent(ctx.signal);
            const deadline = createDeadline(ctx.signal, AGENT_TIMEOUT_MS, attached);
            try { return await runSubagent(deadline.signal); }
            finally { timedOut = deadline.timedOut(); deadline.clear(); }
          };
          const response = await ctx.runTask({
            run: start, background, detachable: !!parent.run.store, output: { kind: "existing" },
            adapter: ({ wait, stop }) => new AgentBackgroundTask(async () => {
              const result = await wait();
              return { agentStatus: settleStatus(result.status), result: result.output };
            }, args.description, {
              timeoutMs: background ? AGENT_TIMEOUT_MS : undefined,
              subagentType: sub.name, agentId, address, parentAddress: parent.address,
              toolCallId: ctx.toolCallId, abort: stop,
            }),
          });
          if (response.kind === "detached") {
            const { taskId } = response;
            const status = "running";
            if (background) {
              return {
                content: [
                  {
                    type: "text",
                    text: [
                      `task_id: ${taskId}`,
                      `agent_id: ${agentId}`,
                      `status: ${status}`,
                      `actual_subagent_type: ${sub.name}`,
                      "automatic_notification: true",
                      "",
                      `description: ${args.description}`,
                      "",
                      `next_step: The completion notice arrives automatically and carries the agent's final answer — do not poll. Resume it later with Agent(resume="${agentId}", prompt=...).`,
                    ].join("\n"),
                  },
                ],
                // The spawn ack IS the registry row: the fold opens the record from these details.
                details: {
                  agent: sub.name,
                  agentId,
                  type: sub.name,
                  status: "running",
                  background: true,
                  taskId,
                  description: args.description,
                } satisfies AgentSpawnDetails & { agent: string },
              };
            }
            return {
              content: [
                {
                  type: "text",
                  text: [
                    `Moved to background task ${taskId} by the user.`,
                    `agent_id: ${agentId}`,
                    `status: ${status}`,
                    `actual_subagent_type: ${sub.name}`,
                    "automatic_notification: true",
                    "",
                    `description: ${args.description}`,
                    "",
                    `next_step: The completion notice arrives automatically and carries the agent's final answer — do not poll. Resume it later with Agent(resume="${agentId}", prompt=...).`,
                  ].join("\n"),
                },
              ],
              details: {
                agent: sub.name,
                agentId,
                type: sub.name,
                status: "running",
                background: true,
                movedToBackground: true,
                taskId,
                description: args.description,
              } satisfies AgentSpawnDetails & { agent: string; movedToBackground: boolean },
            };
          }
          const result = response.value;
          settleChild(parent, result);
          if (timedOut) return timeoutResult(sub.name, agentId);
          return spawnResult(sub.name, agentId, continues ? "resumed" : "completed", result.output, result.usage, settleStatus(result.status), args.description);
        },
      };
    },
  });
}

/** Only an immediate child can be addressed, never an arbitrary conversation path. */
export function buildAgentSendTool<TContext>(parentName: string, parent: RunState<TContext>): Tool {
  return defineTool({
    name: "AgentSend",
    description: "Add instructions to your running subagent by agent_id. Use steer for the next step or follow_up after its current turn. Use Agent(resume=...) after it finishes.",
    parameters: z.object({
      to: z.string().regex(/^[a-zA-Z0-9_-]+$/),
      message: z.string().min(1),
      mode: z.enum(["steer", "follow_up"]).default("steer"),
    }),
    resolve: ({ to, message, mode }) => ({
      approvalRule: "AgentSend",
      accesses: ToolAccesses.none(),
      controlFlow: true,
      display: { title: "Message " + to, detail: message },
      run: async ({ invocationId }) => {
        const { subagentExecutor, store, session } = parent.run;
        let accepted = false;
        if (subagentExecutor) {
          accepted = await subagentExecutor.send?.(parentName, to, message, mode, invocationId) ?? false;
        } else if (store) {
          const address = joinAddress(parent.address, to);
          const meta = await readSubagentMeta(store, address);
          if (meta?.parentAddress === parent.address && meta.parentAgent === parentName) {
            const receipt = session.steerTo(address, message, { kind: "delegation", channel: mode === "steer" ? "steering" : mode });
            if (receipt) {
              await receipt.journaled;
              accepted = true;
            }
          }
        }
        return accepted ? { content: [{ type: "text", text: "Sent to " + to }] } : errResult("No running subagent named " + to + " here.");
      },
    }),
  });
}

// ── Which child a call is for ────────────────────────────────────────────────────────────

interface ChildTarget<TContext> {
  readonly sub: Agent<TContext>;
  readonly agentId: string;
  readonly placement?: ChildPlacement;
  /** The child already has a conversation in its shard. */
  readonly continues: boolean;
}

/** The existing child `resume` names, with the type and environment recorded when it was spawned. */
async function resumedChild<TContext>(
  spawner: SubagentSpawner<TContext>,
  parent: RunState<TContext>,
  ctx: ToolRunContext,
  agentId: string,
): Promise<ChildTarget<TContext> | { readonly error: string }> {
  if (parent.run.store === undefined) {
    return { error: "Agent resume requires a durable session store; none is configured for this session." };
  }
  const address = joinAddress(parent.address, agentId);
  const meta = await readSubagentMeta(parent.run.store, address);
  if (meta === undefined) {
    return { error: `Unknown agent id "${agentId}". Spawn a new subagent, or check the id returned by a prior spawn.` };
  }
  // Two runs appending to one conversation would interleave into nonsense.
  if (parent.run.session.isAgentRunning(address)) {
    return { error: `Agent "${agentId}" is still running. Its completion notice arrives automatically; resume it after that.` };
  }
  const sub = await spawner.resolve(meta.type);
  if (sub === undefined) return { error: `Cannot resume "${agentId}": its agent type "${meta.type}" is not available here.` };
  // A resumed subagent goes back to the environment it was sent to; it cannot move.
  const home = recordedChildEnvironment(parent, meta);
  if ("error" in home) return home;
  const asked = requestedChildEnvironment(parent, ctx);
  const recorded = home.placement?.homeEnvironment ?? parentHomeOf(parent);
  if (asked !== undefined && asked.homeEnvironment !== recorded) {
    return { error: `Cannot resume "${agentId}" on environment "${asked.homeEnvironment}": it runs on "${recorded}". Omit target when resuming.` };
  }
  return { sub, agentId, continues: true, ...(home.placement !== undefined ? { placement: home.placement } : {}) };
}

async function freshChild<TContext>(
  spawner: SubagentSpawner<TContext>,
  parent: RunState<TContext>,
  ctx: ToolRunContext,
  type: string,
  name: string | undefined,
): Promise<ChildTarget<TContext> | { readonly error: string }> {
  const sub = await spawner.resolve(type);
  if (sub === undefined) {
    return { error: `Unknown subagent_type "${type}". Available: ${spawner.available.map((a) => a.name).join(", ")}` };
  }
  // A caller-chosen name IS the agent's id: it addresses the shard, resume looks it up,
  // and peers message it by that name. So it has to be unique here — silently
  // uniquifying it would hand the caller a name that reaches a different agent.
  const chosen = name !== undefined && name.length > 0 ? name : undefined;
  if (chosen !== undefined) {
    const invalid = invalidAgentName(chosen);
    if (invalid !== undefined) return { error: invalid };
    if (parent.run.store !== undefined && (await readSubagentMeta(parent.run.store, joinAddress(parent.address, chosen))) !== undefined) {
      return {
        error: `Agent name "${chosen}" is already taken in this session. Continue that agent with Agent(resume="${chosen}", prompt=...), or choose a different name.`,
      };
    }
  }
  const placement = requestedChildEnvironment(parent, ctx);
  return { sub, agentId: chosen ?? newAgentId(sub.name), continues: false, ...(placement !== undefined ? { placement } : {}) };
}

// ── Shared child-run flow ────────────────────────────────────────────────────────────────

/**
 * Run a child frame, reachable at its address for as long as it runs: `session.steerTo` finds it
 * there, and so do the notices of background work it starts. Every child goes through here.
 */
export async function runChildFrame<TContext>(
  spawner: SubagentSpawner<TContext>,
  agent: Agent<TContext>,
  context: ConversationContext,
  state: RunState<TContext>,
  resumeFrom?: AssistantMessage,
): Promise<RunResult> {
  const unregister = state.run.session.registerFrameBus(state.address, state.steer);
  try {
    return await spawner.run(agent, context, state, resumeFrom);
  } finally {
    unregister();
    await context.flush();
  }
}

interface ChildRunOptions {
  readonly address: string;
  readonly agentInstanceId: string;
  readonly prompt: string;
  readonly parentToolCallId: string;
  /** Per-child abort (deadline / background cancel); defaults to the parent's. */
  readonly signal?: AbortSignal;
  /** Send the child to another environment of the session's table. */
  readonly placement?: ChildPlacement;
  /** Continue the conversation already in the child's shard instead of starting one. */
  readonly continues?: boolean;
}

/**
 * Give a child a prompt and run it to completion in its own journal shard. The one flow behind
 * the static `agent_<name>` tool and the `Agent` tool, foreground or background, new or resumed.
 */
async function runChild<TContext>(
  sub: Agent<TContext>,
  spawner: SubagentSpawner<TContext>,
  parent: RunState<TContext>,
  opts: ChildRunOptions,
): Promise<RunResult> {
  const run = async (): Promise<RunResult> => {
    const state = spawner.derive({
      address: opts.address,
      parentToolCallId: opts.parentToolCallId,
      agentInstanceId: opts.agentInstanceId,
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...opts.placement,
    });
    const prompt: Message = { role: "user", content: [{ type: "text", text: opts.prompt }], timestamp: Date.now() };
    // Appended only once accepted: a refused prompt is audit-only in the child's shard.
    await guardSubagentInput(sub, [prompt], state, spawner);
    let context: ConversationContext;
    if (opts.continues === true) {
      context = await parent.run.session.openFrameContext(opts.address);
    } else {
      context = new ConversationContext({
        store: state.run.store,
        address: state.address,
        ...(state.run.store === undefined ? { onHistoryChange: historyChangeEmitter(state.run.events, state.run.sessionId) } : {}),
      });
    }
    context.appendMessage(prompt, { kind: "delegation" });
    return runChildFrame(spawner, sub, context, state);
  };
  // Root-frame fan-out queues behind a session-wide limiter; a nested spawn does not (holding a
  // permit while waiting for a child that needs one is a deadlock). See `getSpawnLimiter`.
  const limiter = getSpawnLimiter(parent, parent.run.maxConcurrentSubagents);
  return limiter === undefined ? run() : limiter.run(run);
}

/**
 * Fold a settled FOREGROUND child run into the parent frame: account its usage (minus
 * `prior.usage` when resuming a continuation whose earlier turns were already accounted)
 * and re-throw an interruption as the structured tool-suspension signal. Background
 * children never come through here — their usage stays in their own ledger.
 */
function settleChild<TContext>(parent: RunState<TContext>, result: RunResult, prior?: InterruptionExecution): void {
  parent.budget.chargeChild(result.executionUsage ?? result, prior);
  bubbleInterruption(result);
}

// ── Foreground interruption continuation ─────────────────────────────────────────────────

function childContinuation<TContext>(
  parent: RunState<TContext>,
  parentToolCallId: string,
): InterruptionFrame | undefined {
  const interruption = parent.interruption;
  if (!interruption) return undefined;
  const parentFrame = interruption.frames[parent.frameId];
  const childFrameId = parentFrame?.children[parentToolCallId];
  return childFrameId ? interruption.frames[childFrameId] : undefined;
}

async function resumeInterruptedChild<TContext>(
  root: Agent<TContext>,
  frame: InterruptionFrame,
  spawner: SubagentSpawner<TContext>,
  parent: RunState<TContext>,
  parentToolCallId: string,
  signal: AbortSignal,
  placement?: ChildPlacement,
): Promise<RunResult> {
  if (!parent.run.store) throw new Error("Cannot resume an interrupted sub-agent without a durable session store.");
  const active = spawner.resolveInGraph(root, frame.agent.key);
  if (!active) throw new Error(`Cannot resume sub-agent: active agent "${frame.agent.key}" is unavailable.`);
  const childState = spawner.derive({
    address: frame.address,
    parentToolCallId,
    signal,
    resumeFrame: frame,
    ...placement,
  });
  const childContext = await parent.run.session.openFrameContext(frame.address);
  childState.run.session.setLiveContext(frame.address, childContext);
  const resumeFrom = findAnchoredAssistant(childContext.messages, frame.anchor);
  return runChildFrame(spawner, active, childContext, childState, resumeFrom);
}

// ── Environment placement ───────────────────────────────────────────────────────────────

/** Where a child runs when it is sent away from its parent's home environment. */
interface ChildPlacement {
  readonly homeEnvironment: string;
  readonly environment: Environment;
  /** Set when the environment is `home-only` for subagents: the child reaches nothing else. */
  readonly reachableEnvironments?: readonly string[];
}

/** The placement on `name`, with that environment's subagent access applied. */
function placementOn<TContext>(parent: RunState<TContext>, name: string, environment: Environment): ChildPlacement {
  const homeOnly = parent.run.environments?.getSubagentAccess(name) === "home-only";
  return { homeEnvironment: name, environment, ...(homeOnly ? { reachableEnvironments: [name] } : {}) };
}

function parentHomeOf<TContext>(parent: RunState<TContext>): string | undefined {
  return parent.homeEnvironment ?? parent.run.environments?.rootName;
}

/**
 * The placement an Agent call asked for with `target`, or `undefined` when the child simply runs
 * where its parent does (no target, a single-environment session, or the parent's own home —
 * which keeps the parent's actual instance, a workflow worktree for instance).
 */
function requestedChildEnvironment<TContext>(parent: RunState<TContext>, ctx: ToolRunContext): ChildPlacement | undefined {
  const name = ctx.environmentName;
  if (name === undefined || name === parentHomeOf(parent)) return undefined;
  return placementOn(parent, name, ctx.environment);
}

/** The placement a subagent's meta recorded, resolved against this session's table. */
function recordedChildEnvironment<TContext>(
  parent: RunState<TContext>,
  meta: SubagentMeta,
): { readonly placement?: ChildPlacement } | { readonly error: string } {
  const name = meta.environment;
  if (name === undefined || name === parentHomeOf(parent)) return {};
  const entry = parent.run.environments?.get(name);
  if (entry === undefined) {
    return { error: `Cannot resume agent "${meta.agentId}": it ran on environment "${name}", which this session does not have.` };
  }
  if (!entry.available) {
    return { error: `Cannot resume agent "${meta.agentId}": it runs on environment "${name}", which is not connected right now.` };
  }
  return { placement: placementOn(parent, name, entry.environment) };
}

function bubbleInterruption(result: RunResult): void {
  if (result.status !== "interrupted") return;
  const interruption = getInterruptionState(result);
  if (!interruption) throw new Error("Interrupted sub-agent did not provide structured continuation state.");
  throw new ToolInterruptionSignal(interruption);
}

export async function guardSubagentInput<TContext>(
  agent: Agent<TContext>,
  input: readonly Message[],
  state: RunState<TContext>,
  spawner: SubagentSpawner<TContext>,
): Promise<void> {
  try {
    await runInputGuardrails(agent.guardrails.input ?? [], {
      agent,
      input,
      context: spawner.createRunContext(state),
    });
  } catch (error) {
    if (!isGuardrailTripwireError(error)) throw error;
    const blocked = {
      type: "guardrail.blocked",
      stage: error.stage,
      guardrail: error.guardrailName,
      agent: error.agentName ?? agent.name,
      message: error.message,
    } as const;
    if (state.run.store) {
      await state.run.store.appendRecord({
        ...blocked,
        address: state.address,
        input: [...input],
      });
    } else {
      await state.run.events.emit({
        ...blocked,
        address: state.address,
        sessionId: state.run.sessionId,
      });
    }
    throw error;
  }
}

// ── Deadline + result helpers ────────────────────────────────────────────────────────────

/** 30 minutes — the fixed foreground + background subagent deadline. */
const AGENT_TIMEOUT_MS = 30 * 60 * 1000;

interface Deadline {
  readonly signal: AbortSignal;
  /** True once the timer (not a parent/user abort) fired — lets the caller report the cause. */
  timedOut(): boolean;
  clear(): void;
}

/** A child abort signal that fires when `parent` aborts OR after `ms` elapses. `timedOut()`
 *  distinguishes the deadline from a parent/user abort so the caller reports the right cause. */
function createDeadline(parent: AbortSignal, ms: number, active: () => boolean = () => true): Deadline {
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = (): void => controller.abort(parent.reason);
  if (parent.aborted) {
    controller.abort(parent.reason);
  } else {
    parent.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    if (!active()) return; // A foreground deadline ends on successful adoption.
    timedOut = true;
    controller.abort(new Error("Agent deadline exceeded"));
  }, ms);
  // Don't let the pending timer keep the process alive.
  (timer as unknown as { unref?: () => void }).unref?.();
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    clear: () => {
      clearTimeout(timer);
      parent.removeEventListener("abort", onParentAbort);
    },
  };
}

function timeoutResult(name: string, agentId: string): ToolResult {
  return {
    content: [
      {
        type: "text",
        text: [
          `agent_id: ${agentId}`,
          `actual_subagent_type: ${name}`,
          "status: failed",
          "",
          "subagent error: Agent timed out after 30 minutes.",
          `resume_hint: Continue with Agent(resume="${agentId}", prompt="continue"). Use agent_id only; do not set subagent_type. The subagent retains its prior context; redo any unfinished tool call if its result was lost.`,
        ].join("\n"),
      },
    ],
    isError: true,
    details: { agent: name, agentId, type: name, status: "error" } satisfies AgentSpawnDetails & { agent: string },
  };
}

function settleStatus(status: RunStatus): SubagentStatus {
  // "skipped" folds into "completed": a capability answered instead of the model, but from the
  // parent's point of view the child finished and produced output.
  return status === "interrupted" ? "paused" : status === "aborted" ? "cancelled" : status === "error" ? "error" : "completed";
}

function errResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function spawnResult(
  name: string,
  agentId: string,
  verb: string,
  output: string,
  usage: Usage,
  status: SubagentStatus,
  description?: string,
): ToolResult {
  return {
    content: [{ type: "text", text: [`agent_id: ${agentId}`, `actual_subagent_type: ${name}`, `status: ${verb}`, "", "[summary]", output].join("\n") }],
    // These details are the spawn/settle record the subagent fold reads — the tool result
    // is the registry row, not an input to some separate ledger.
    details: { agent: name, agentId, usage, type: name, status, background: false, description } satisfies AgentSpawnDetails & { agent: string },
  };
}

async function dispatchChild<T>(
  parent: RunState<T>, executor: SubagentExecutor, ctx: ToolRunContext,
  request: Omit<SubagentRequest, "runId" | "toolCallId" | "invocationId">, direct: boolean,
): Promise<ToolResult> {
  // A nested call cannot park its parent. Reject before enqueuing a child with no waiter.
  if (ctx.nested && !request.background) return errResult("Call scheduled foreground agents directly.");
  if (ctx.resumed) {
    const result = ctx.resumed.answer as SubagentCompletion;
    if (!result || result.taskId !== ctx.resumed.state) return errResult("Invalid subagent completion.");
    parent.budget.chargeChild(result.executionUsage ?? result);
    if (direct) return subagentResult(result.type, result.output, result.usage, result.status, result.agentId);
    const status = settleStatus(result.status);
    return {
      ...spawnResult(result.type, result.agentId, status, result.output, result.usage, status, request.description),
      ...(status === "completed" ? {} : { isError: true }),
    };
  }
  const { toolCallId, invocationId } = ctx;
  const ticket = await executor.submit({ ...request, runId: parent.run.runId, toolCallId, invocationId });
  if (!request.background) return ctx.suspend({ kind: SUBAGENT_WAIT, display: { taskId: ticket.taskId } }, ticket.taskId);
  return {
    content: [{ type: "text", text: [
      "task_id: " + ticket.taskId, "agent_id: " + ticket.agentId, "status: running",
      "actual_subagent_type: " + ticket.type, "automatic_notification: true",
    ].join("\n") }],
    details: { ...ticket, agent: ticket.type, status: "running", background: true, description: request.description },
  };
}
