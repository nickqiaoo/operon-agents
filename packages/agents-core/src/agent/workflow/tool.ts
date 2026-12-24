import os from "node:os";
import { SUBAGENT_WAIT, type SubagentCompletion } from "../subagent-executor.ts";
import { z } from "zod";
import type { Message } from "../../protocol/index.ts";
import { ExecutionBudget } from "../../conversation/turn.ts";
import { errorMessage, isAbortError } from "../../conversation/errors.ts";
import { ConversationContext } from "../../conversation/context.ts";
import { historyChangeEmitter } from "../run-support.ts";
import { defineTool } from "../../tool/define.ts";
import { ToolAccesses } from "../../tool/access.ts";
import type { Tool, ToolResult } from "../../tool/types.ts";
import { resolveToolPath } from "../../tool/support/tool-path.ts";
import { readTextFile, writeTextFile } from "../../tool/support/environment-ops.ts";
import type { Environment } from "../../tool/environment.ts";
import { joinAddress } from "../../events/index.ts";
import { WorkflowBackgroundTask } from "../../capabilities/background/workflow-task.ts";

/** Claude Code's cap on a workflow result carried in its completion notice. */
const WORKFLOW_RESULT_MAX_CHARS = 8_000;
import type { RunResult, RunState, SubagentSpawner } from "../runner.ts";
import { newAgentId } from "../subagent.ts";
import { guardSubagentInput, runChildFrame } from "../subagent-tools.ts";
import { createWorktree } from "../worktree.ts";
import {
  runWorkflow,
  parseWorkflow,
  WorkflowJournal,
  journalAddress,
  workflowPrompt,
  makeStructuredOutputTool,
  cloneAgentWithTool,
  validateValue,
  cloneAgentWithModel,
  structuredInstruction,
  WORKFLOW_AGENT_TIMEOUT_MS,
  type WorkflowHostHooks,
  type WorkflowProgressEvent,
  type RunWorkflowResult,
  type WorkflowRunDetails,
} from "./index.ts";

/**
 * Fail a step whose agent did not finish, with the reason. Its text is partial or empty, and
 * returning it would journal the step as done, so a resumed run would reuse it.
 */
function assertStepCompleted(result: RunResult): void {
  switch (result.status) {
    case "completed":
      return;
    case "error":
      throw new Error(result.error.message);
    case "guardrail_blocked":
      throw new Error(`blocked by guardrail "${result.guardrail.guardrail}"`);
    case "interrupted":
      throw new Error("the agent stopped to wait for an approval or an answer, which a workflow step cannot do");
    case "aborted":
      // A cancelled workflow is reported by the runtime. What is left is this step's own deadline.
      throw new Error(`the agent was stopped, or ran past ${WORKFLOW_AGENT_TIMEOUT_MS / 60_000} minutes`);
    default:
      throw new Error(`the agent ended without an answer (${result.status})`);
  }
}

/**
 * The Workflow tool — a deterministic JS orchestration runtime over subagents.
 * The script runs in a hardened VM (see workflow/sandbox.ts); its agent() hook spawns
 * subagents through the shared `SubagentSpawner` (the same `AgentRun` the Agent tool
 * uses), so token usage feeds a REAL budget and structured output is enforced by
 * injecting a StructuredOutput tool into the subagent.
 *
 * Independent of the Runner: it receives the engine's spawner + the parent runtime, and
 * runs sub-agents by forking a child frame (`spawner.derive`) and calling `spawner.run`.
 */
export function buildWorkflowTool<TContext>(
  spawner: SubagentSpawner<TContext>,
  parent: RunState<TContext>,
): Tool {

  const executor = parent.run.subagentExecutor || undefined;

  // Build the host hooks. `emitProgress` + `abortSignal` differ between the
  // foreground (tool progress) and background (task sink) paths; subagent usage
  // accumulates into `workflowBudget` so the caller can fold it into parent.budget.usage.
  const buildHooks = (
    emitProgress: (event: WorkflowProgressEvent) => void,
    abortSignal: AbortSignal,
    tokenBudget: number | null,
    workflowBudget: ExecutionBudget,
    parentToolCallId: string,
  ): WorkflowHostHooks => {
    const baseline = parent.budget.usage.output;
    return {
      concurrency: Math.min(16, Math.max(2, os.cpus().length - 2)),
      abortSignal,
      budget: { total: tokenBudget, getTurnSpent: () => baseline },
      resolveWorkflowScript: (name) => readNamedWorkflow(parent.environment, name),
      emitProgress,
      runAgent: async ({ prompt, agentType, model, schema, isolation, signal, onStart }) => {
        const found = await spawner.resolve(agentType ?? spawner.defaultType);
        if (found === undefined) {
          throw new Error(`unknown agentType "${agentType ?? spawner.defaultType}". Available: ${spawner.available.map((a) => a.name).join(", ")}`);
        }
        const sub = model === undefined ? found : cloneAgentWithModel(found, model);
        const agentId = newAgentId(sub.name);
        const address = joinAddress(parent.address, agentId);
        // Publish + journal the stable identity before any work runs, so the orchestration
        // event can be joined to this child's Session AgentEvents and interruption is resumable.
        onStart({ agentId, address });

        let runEnvironment = parent.environment;
        let cleanupWorktree: (() => Promise<void>) | undefined;
        if (isolation === "worktree") {
          const wt = await createWorktree(parent.environment, { label: agentId, required: true });
          runEnvironment = wt.environment;
          cleanupWorktree = wt.cleanup;
          emitProgress({ type: "log", message: `🌳 ${agentId}: isolated worktree at ${wt.cwd}` });
        }

        // Per-agent abort: workflow signal OR an absolute stall timeout.
        const controller = new AbortController();
        const onAbort = (): void => controller.abort();
        if (signal.aborted) controller.abort();
        else signal.addEventListener("abort", onAbort, { once: true });
        const timer = setTimeout(() => controller.abort(), WORKFLOW_AGENT_TIMEOUT_MS);

        const childState = spawner.derive({ address, environment: runEnvironment, signal: controller.signal, parentToolCallId });
        const childContext = new ConversationContext({
          store: parent.run.store,
          address,
          ...(parent.run.store === undefined
            ? { onHistoryChange: historyChangeEmitter(parent.run.events, parent.run.sessionId) }
            : {}),
        });
        let outputTokens = 0;
        try {
          // Plain agent — return the final text.
          if (schema === undefined) {
            const promptMessage: Message = { role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() };
            await guardSubagentInput(sub, [promptMessage], childState, spawner);
            childContext.seed([promptMessage]);
            const result = await runChildFrame(spawner, sub, childContext, childState);
            workflowBudget.chargeChild(result.executionUsage ?? result);
            assertStepCompleted(result);
            return { value: result.output, outputTokens: result.usage.output, agentId, address };
          }
          // Structured agent — inject StructuredOutput, nudge-retry in-conversation.
          const { tool, capture } = makeStructuredOutputTool(schema);
          const childAgent = cloneAgentWithTool(sub, tool);
          const promptMessage: Message = {
            role: "user",
            content: [{ type: "text", text: prompt + structuredInstruction(schema) }],
            timestamp: Date.now(),
          };
          await guardSubagentInput(childAgent, [promptMessage], childState, spawner);
          childContext.seed([promptMessage]);
          const maxAttempts = 3;
          let lastError = "";
          for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            capture.called = false;
            capture.value = undefined;
            const prior = childState.budget.snapshot();
            const result = await runChildFrame(spawner, childAgent, childContext, childState);
            outputTokens += workflowBudget.chargeChild(result.executionUsage ?? result, prior).output;
            if (capture.called) {
              const verdict = validateValue(schema, capture.value);
              if (verdict.ok) return { value: capture.value, outputTokens, agentId, address };
              lastError = verdict.error;
              childContext.appendMessage({
                role: "user",
                content: [{ type: "text", text: `Your StructuredOutput argument failed schema validation: ${lastError}. Call StructuredOutput again with corrected JSON.` }],
                timestamp: Date.now(),
              });
            } else {
              // Only an agent that finished can be told to submit its answer.
              assertStepCompleted(result);
              lastError = "you did not call StructuredOutput";
              childContext.appendMessage({
                role: "user",
                content: [{ type: "text", text: "You did not call the StructuredOutput tool. You MUST call it now with your answer." }],
                timestamp: Date.now(),
              });
            }
          }
          throw new Error(`subagent produced no schema-valid structured output after ${maxAttempts} attempts: ${lastError}`);
        } finally {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          await childContext.flush();
          if (cleanupWorktree) await cleanupWorktree();
        }
      },
    };
  };

  const input = z.object({
    script: z.string().optional().describe("Self-contained workflow script. Must begin with `export const meta = { name, description, phases }` (pure literal, no computed values) followed by the script body using agent()/parallel()/pipeline()/phase()."),
    name: z.string().optional().describe("Name of a predefined workflow (from the workspace `.agents/workflows/`). Resolves to a self-contained script."),
    scriptPath: z.string().optional().describe("Path to a workflow script file in the workspace. Every Workflow invocation persists its script under `.agents/runs/` and returns the path in the tool result. To iterate, edit that file with Write/Edit and re-invoke Workflow with the same `scriptPath` instead of re-sending the full script. Takes precedence over `script` and `name`."),
    args: z.unknown().optional().describe("Value exposed to the script as the global `args` (pass real JSON, not a stringified value)."),
    resumeFromRunId: z.string().optional().describe("Resume a prior run; unchanged agent() calls return cached results instantly."),
    tokenBudget: z.number().optional().describe("Output-token target for the run; enables budget.remaining()-guarded loops in the script."),
    run_in_background: z.boolean().optional().describe("Run detached and return a task_id immediately (recommended for long workflows). A completion notice arrives on its own and carries the run's result — do not poll. Requires a BackgroundManager."),
  });

  return defineTool({
    name: "Workflow",
    description: executor
      ? "Run an inline deterministic workflow. Use agent(prompt, {agentType}) for a text result. Each step runs in a separate session. Only inline script, args, tokenBudget and resumeFromRunId are supported."
      : workflowPrompt(),
    parameters: executor ? input.omit({ scriptPath: true, name: true, run_in_background: true }).strict() : input,
    resolve: (args: z.infer<typeof input>) => ({
      approvalRule: "Workflow",
      accesses: ToolAccesses.all(),
      controlFlow: true,
      display: { title: "Workflow", detail: args.name ?? args.scriptPath ?? "inline script" },
      run: async (ctx): Promise<ToolResult> => {
        if (executor && ctx.nested) return errResult("Call scheduled workflows directly.");
        if (executor && (args.run_in_background || args.name || args.scriptPath)) return errResult("Scheduled workflows require an inline script or a journal.");
        if (args.run_in_background === true && parent.run.store === undefined) {
          return errResult("Background Workflow execution requires a durable session store because the result lives in the workflow journal.");
        }
        // ── Resolve the script source. Precedence: scriptPath > script > name > the journal. ──
        //
        // The journal entry is what makes a resume self-contained. Every other source is a
        // path into the workspace — a file the model may have edited since, that a later run
        // of the same workflow may have replaced, and that does not exist at all if the
        // environment is a sandbox that has since been rebuilt. Resuming against a DIFFERENT
        // script is worse than failing: the journal keys are chained hashes of each agent's
        // prompt, so one changed prompt misses every cache entry after it and silently
        // re-runs the whole workflow for real money.
        let script: string | null = null;
        const resumeId = args.resumeFromRunId;
        const noExplicitSource =
          (args.scriptPath === undefined || args.scriptPath.length === 0) &&
          (args.script === undefined || args.script.trim().length === 0) &&
          (args.name === undefined || args.name.length === 0);
        if (resumeId !== undefined && resumeId.length > 0 && noExplicitSource) {
          const priorJournal = parent.run.session.newWorkflowJournal(resumeId, ctx.toolCallId);
          await priorJournal.load();
          const recorded = priorJournal.recordedScript();
          if (recorded === undefined) {
            return errResult(
              `No recorded script for runId "${resumeId}" — that run predates script recording, or its journal is gone. Pass \`script\`/\`scriptPath\` explicitly.`,
            );
          }
          script = recorded;
        } else if (args.scriptPath !== undefined && args.scriptPath.length > 0) {
          try {
            const safePath = await resolveToolPath(args.scriptPath, ctx.environment, "read");
            script = await readTextFile(ctx.environment, safePath);
          } catch (err) {
            return errResult(`Could not read scriptPath: ${err instanceof Error ? err.message : String(err)}`);
          }
        } else if (args.script !== undefined && args.script.trim().length > 0) {
          script = args.script;
        } else if (args.name !== undefined && args.name.length > 0) {
          script = await readNamedWorkflow(ctx.environment, args.name);
          if (script === null) return errResult(`No saved workflow named "${args.name}" in the workspace .agents/workflows/.`);
        } else {
          return errResult("Provide one of: `scriptPath` (workspace file), `script` (inline), `name` (saved workflow), or `resumeFromRunId` alone to replay a recorded run.");
        }

        const parsed = parseWorkflow(script);
        if ("error" in parsed) return errResult(`Invalid workflow script: ${parsed.error}`);
        const { meta, scriptBody } = parsed;

        const continuation = ctx.resumed?.state as { runId: string; key: string; taskId: string; index: number; label: string } | undefined;
        const runId = continuation?.runId ?? args.resumeFromRunId ?? newAgentId("wf");
        const tokenBudget = args.tokenBudget ?? null;
        // Persist the resolved script to the workspace and hand back its path, so the
        // model can Write/Edit it and re-run via `scriptPath` instead of re-sending the whole
        // script. Goes through the Environment → on a server it lands in the sandbox, never the
        // host disk. Best-effort: a persist failure never fails the run (path is left undefined).
        const persistedScriptPath = executor ? undefined : await persistRunScript(ctx.environment, meta.name, runId, script);
        // Resume journals come from the session port: the workflow capability's manager, or
        // the in-memory fallback Session.open provides when no capability is attached — either
        // way bound to the session's store. Discovery needs no writes: the tool results below
        // carry the run's lifecycle in `details`, and the `/workflows` list is a fold over the
        // conversation (snapshot.ts).
        const mkJournal = (id: string): WorkflowJournal => parent.run.session.newWorkflowJournal(id, ctx.toolCallId);
        // Timestamps are stamped HOST-side (Date.now is banned only inside the sandbox).
        const startedAt = new Date().toISOString();
        const runDetails = (status: WorkflowRunDetails["status"], endedAt?: string, outputTokens?: number): WorkflowRunDetails => ({
          workflow: meta.name,
          runId,
          status,
          background: args.run_in_background === true,
          description: meta.description,
          startedAt,
          endedAt,
          outputTokens,
        });
        const emitStorelessProgress = (event: WorkflowProgressEvent): void => {
          if (parent.run.store !== undefined) return;
          void parent.run.events.emit({
            address: journalAddress(runId),
            sessionId: parent.run.sessionId,
            type: "workflow.progress",
            runId,
            ...(ctx.toolCallId !== undefined ? { toolCallId: ctx.toolCallId } : {}),
            progress: event,
          });
        };
        /** Write the inputs before anything runs, so an interrupted run is still replayable. */
        const openJournal = async (journal: WorkflowJournal): Promise<void> => {
          await journal.load();
          // The SOURCE, not `scriptBody`: parseWorkflow strips the `meta` block off the front,
          // so a body cannot be parsed again. A resume re-parses what it reads back.
          await journal.recordRun(meta.name, script, args.args, {
            parentAddress: parent.address,
            parentToolCallId: ctx.toolCallId,
          });
        };
        /** Write what the run produced. Makes the address self-contained: inputs, every agent
         *  result, and the payload — so a reader never has to replay just to see the answer. */
        const closeJournal = async (journal: WorkflowJournal, outcome: RunWorkflowResult): Promise<void> => {
          await journal.recordOutcome({
            status: outcome.ok ? "completed" : "failed",
            ok: outcome.ok,
            ...(outcome.ok ? { result: outcome.result } : { error: outcome.error }),
            failures: outcome.failures,
            agentCount: outcome.agentCount,
          });
        };
        /** The one execution boundary for every mode. It owns both journal brackets, so callers
         *  cannot forget the terminal record on failure or abort. */
        const executeJournaled = async (
          journal: WorkflowJournal,
          hooks: WorkflowHostHooks,
        ): Promise<RunWorkflowResult> => {
          await openJournal(journal);
          try {
            const outcome = await runWorkflow({ meta, scriptBody, args: args.args, hooks, journal });
            await closeJournal(journal, outcome);
            return outcome;
          } catch (error) {
            const events = journal.readEvents();
            const failures = events.flatMap((event) => (event.type === "error" ? [event.error] : []));
            await journal.recordOutcome({
              status: isAbortError(error) ? "aborted" : "failed",
              ok: false,
              error: errorMessage(error),
              failures,
              agentCount: events.filter((event) => event.type === "started").length,
            });
            throw error;
          }
        };
        const payloadOf = (outcome: RunWorkflowResult): string =>
          safeJsonStringify({
            runId,
            name: meta.name,
            ok: outcome.ok,
            result: outcome.ok ? outcome.result : undefined,
            error: outcome.ok ? undefined : outcome.error,
            failures: outcome.failures,
            agentCount: outcome.agentCount,
            // Editable via Write/Edit; pass back as `scriptPath` to re-run without resending.
            scriptPath: persistedScriptPath,
          });
        if (executor) {
          // Evaluate just up to the next missing journal entry. Never keep a VM or
          // semaphore resident while a child waits for a worker slot.
          const journal = mkJournal(runId);
          if (!continuation) await openJournal(journal);
          else {
            await journal.load();
            const result = ctx.resumed?.answer as SubagentCompletion;
            if (!result || continuation.taskId !== result.taskId) return errResult("Invalid workflow completion");
            parent.budget.chargeChild(result.executionUsage ?? result);
            const label = { index: continuation.index, label: continuation.label };
            if (result.status !== "completed") {
              await journal.recordError(continuation.key, result.agentId, result.output, label);
              await journal.recordOutcome({ status: "failed", ok: false, error: result.output, failures: [result.output], agentCount: continuation.index });
              return errResult(result.output);
            }
            if (!journal.getResult(continuation.key)) await journal.recordResult(continuation.key, result.agentId, result.output, label);
          }
          const boundary = new AbortController();
          let step: Parameters<WorkflowHostHooks["runAgent"]>[0] | undefined;
          const hooks: WorkflowHostHooks = {
            concurrency: 1, abortSignal: AbortSignal.any([ctx.signal, boundary.signal]),
            emitProgress: emitStorelessProgress, budget: { total: tokenBudget, getTurnSpent: () => parent.budget.usage.output },
            async runAgent(next) {
              step ??= next;
              boundary.abort();
              throw new Error("Workflow suspended");
            },
          };
          const outcome = await runWorkflow({ meta, scriptBody, args: args.args, hooks, journal })
            .catch(error => { if (!step) throw error; return undefined; });
          if (step) {
            ctx.signal.throwIfAborted();
            if (step.model || step.isolation || step.schema) return errResult("Scheduled workflow steps support the registered agent's text output only.");
            const type = step.agentType ?? spawner.defaultType;
            if (!spawner.available.some(a => a.name === type)) return errResult("Unknown agent type " + type);
            const ticket = await executor.submit({
              parent: spawner.parentName!, type, prompt: step.prompt, description: step.label,
              toolCallId: ctx.toolCallId, invocationId: ctx.invocationId,
              runId: parent.run.runId + "/" + step.journalKey, background: false,
            });
            await journal.recordStarted(step.journalKey, ticket.agentId, { index: step.index, label: step.label });
            return ctx.suspend({ kind: SUBAGENT_WAIT, display: { taskId: ticket.taskId } }, {
              runId, taskId: ticket.taskId, key: step.journalKey, index: step.index, label: step.label,
            });
          }
          if (!outcome) return errResult("Missing workflow outcome");
          await closeJournal(journal, outcome);
          return { content: [{ type: "text", text: payloadOf(outcome) }], isError: !outcome.ok,
            details: runDetails(outcome.ok ? "completed" : "failed", new Date().toISOString()) };
        }

        // The journal already holds the full result. Only the completion notice is capped.
        const settleReportOf = (outcome: RunWorkflowResult): string => {
          const payload = payloadOf(outcome);
          if (payload.length <= WORKFLOW_RESULT_MAX_CHARS) return payload;
          const hint = journal.outputIncomplete
            ? "\n… (truncated, workflow journal incomplete)"
            : "\n… (truncated, use BackgroundOutput with this task_id to read the workflow journal)";
          return payload.slice(0, WORKFLOW_RESULT_MAX_CHARS - hint.length).replace(/[\uD800-\uDBFF]$/, "") + hint;
        };

        const background = args.run_in_background === true;
        const journal = mkJournal(runId);
        const workflowBudget = new ExecutionBudget(parent.budget.maxTurns);
        const emitTo = (event: WorkflowProgressEvent): void => {
          emitStorelessProgress(event);
          ctx.output.progress({ kind: "custom", customKind: "workflow", customData: event, text: renderWorkflowProgress(event) });
        };
        const start = () => executeJournaled(journal, buildHooks(emitTo, ctx.signal, tokenBudget, workflowBudget, ctx.toolCallId));
        try {
          const response = await ctx.runTask({
            run: start, background, detachable: !!parent.run.store, output: { kind: "existing" },
            adapter: ({ wait, stop }) => new WorkflowBackgroundTask(async () => {
              const outcome = await wait();
              return { runStatus: outcome.ok ? "completed" : "failed", result: settleReportOf(outcome), outputIncomplete: journal.outputIncomplete };
            }, meta.name, {
              timeoutMs: background ? 60 * 60 * 1000 : undefined,
              workflowName: meta.name, runId, address: journalAddress(runId),
              parentAddress: parent.address, toolCallId: ctx.toolCallId, abort: stop,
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
                      `runId: ${runId}`,
                      `workflow: ${meta.name}`,
                      `status: ${status}`,
                      "automatic_notification: true",
                      "",
                      `description: ${meta.description}`,
                      ...(meta.phases ? [`phases: ${meta.phases.map((p) => p.title).join(" → ")}`] : []),
                      ...(persistedScriptPath !== undefined ? [`persisted_script: ${persistedScriptPath} (edit with Write/Edit, re-run via scriptPath)`] : []),
                      "",
                      `next_step: A completion notice arrives automatically with the run's result — do not poll. Re-run cached with resumeFromRunId="${runId}".`,
                    ].join("\n"),
                  },
                ],
                // The spawn ack IS the discovery row: the fold opens the record from these details.
                details: { ...runDetails("running"), taskId },
              };
            }
            return {
              content: [
                {
                  type: "text",
                  text: [
                    `Moved to background task ${taskId} by the user.`,
                    `runId: ${runId}`,
                    `workflow: ${meta.name}`,
                    "automatic_notification: true",
                    "",
                    `next_step: A completion notice arrives automatically with the run's result — do not poll. Re-run cached with resumeFromRunId="${runId}".`,
                  ].join("\n"),
                },
              ],
              details: { ...runDetails("running"), taskId, movedToBackground: true },
            };
          }
          const outcome = response.value;
          return {
            content: [{ type: "text", text: payloadOf(outcome) }],
            details: {
              ...runDetails(outcome.ok ? "completed" : "failed", new Date().toISOString(), workflowBudget.usage.output),
              usage: workflowBudget.usage,
            },
            isError: !outcome.ok,
          };
        } catch (error) {
          return {
            content: [{ type: "text", text: `Workflow run ${ctx.signal.aborted ? "aborted" : "failed"}: ${error instanceof Error ? error.message : String(error)}` }],
            isError: true,
            details: runDetails(ctx.signal.aborted ? "aborted" : "failed", new Date().toISOString(), workflowBudget.usage.output),
          };
        } finally {
          if (!background) parent.budget.chargeChild(workflowBudget.snapshot());
        }
      },
    }),
  });
}

// ── Local helpers (moved out of runner.ts with the tool) ──

const WORKFLOW_DIR = ".agents/workflows";
// Run-scratch lives OUTSIDE `.agents/workflows` so a read-only provisioned workflow library
// (e.g. an R2 mount at `.agents/workflows` on a server) never blocks the persist write.
const WORKFLOW_RUNS_DIR = ".agents/runs";

/**
 * Persist the resolved script to `.agents/workflows/runs/<name>.js` in the workspace (via the
 * Environment — sandbox on a server, never the host disk) and return that path.
 * Every invocation drops an editable copy so the model can Write/Edit it and re-run via
 * `scriptPath`. Best-effort — returns undefined (never throws) if the write fails, so persistence
 * never blocks a run. Keyed by workflow name (stable across iterations of the "same" workflow);
 * curated named workflows live one level up in `.agents/workflows/`, so `runs/` never shadows them.
 */
async function persistRunScript(
  environment: Environment,
  name: string,
  runId: string,
  script: string,
): Promise<string | undefined> {
  // Named per RUN, not per workflow. Sharing a filename across runs of the same workflow meant
  // the second run silently overwrote the first — taking with it any edit the model had made,
  // and leaving a `resumeFromRunId` for the older run pointed at a script whose prompts no
  // longer match its journal keys, so every cached agent misses and re-runs for real.
  const safeName = name.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "") || "workflow";
  const rel = `${WORKFLOW_RUNS_DIR}/${safeName}.${runId}.js`;
  try {
    await environment.files.makeDir(await resolveToolPath(WORKFLOW_RUNS_DIR, environment, "write"));
    await writeTextFile(environment, await resolveToolPath(rel, environment, "write"), script);
    return rel;
  } catch {
    return undefined;
  }
}

/**
 * Read a saved workflow by name from the workspace `.agents/workflows/` dir, VIA the
 * environment — so it resolves inside the sandbox workspace, never the host
 * filesystem (the model writes these with Write; it reads them back from the same
 * place). Tries `<name>`, `<name>.js`, `<name>.mjs`; returns null if none exist.
 */
async function readNamedWorkflow(environment: Environment, name: string): Promise<string | null> {
  if (!/^[a-zA-Z0-9._-]+$/.test(name) || name.includes("..")) return null;
  for (const ext of ["", ".js", ".mjs"]) {
    try {
      const safePath = await resolveToolPath(`${WORKFLOW_DIR}/${name}${ext}`, environment, "read");
      return await readTextFile(environment, safePath);
    } catch {
      // not found / not this extension — try the next
    }
  }
  return null;
}

function errResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function renderWorkflowProgress(event: WorkflowProgressEvent): string {
  if (event.type === "started") return `▸ workflow: ${event.name}`;
  if (event.type === "phase") return `▸ phase: ${event.title}`;
  if (event.type === "log") return event.message;
  if (event.type === "outcome") return `${event.ok ? "✓" : "✗"} workflow ${event.status}${event.error ? `: ${event.error}` : ""}`;
  const r = event.record;
  if (r.state === "queued") return `… [${r.index}] ${r.label}${r.phase ? ` (${r.phase})` : ""}`;
  if (r.state === "running") return `→ [${r.index}] ${r.label}${r.phase ? ` (${r.phase})` : ""}`;
  if (r.state === "error") return `✗ [${r.index}] ${r.label}: ${r.error ?? ""}`;
  return `✓ [${r.index}] ${r.label}`;
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

