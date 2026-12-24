/**
 * The RunCode tool: takes the model's program, exposes this step's tools to it as `tools.*`,
 * runs it in the code runtime, and returns what the program printed or returned.
 *
 * Every `tools.X(args)` the program makes goes through `ToolRunContext.dispatch` — the engine's
 * own pipeline for a nested call — so it faces the same hooks and permissions a direct call
 * would. This file adds only the program-side policy: how many calls, how many at once, what a
 * binding resolves to (the tool's structured result when its schema declares `outputSchema`,
 * otherwise its text), and how failures reach the program (`ToolCallError`).
 *
 * ── Pausing for an approval ──
 *
 * A nested call may need the user's approval when nobody is there to give it (a server, a
 * closed terminal). The engine cannot pause a nested call, but this tool can pause ITSELF:
 * it stops the program, records every nested call that already ran in a journal (a durable KV
 * the host supplies), and suspends with the approval request. When the user answers, the
 * program runs again from the top; calls found in the journal return their recorded result
 * without executing, the call that asked is dispatched with the answer, and the rest run
 * live. The program never sees the pause — only its own code, re-executed against the same
 * results. Same idea as the Workflow tool's journal, for the same reason: re-running a
 * program must not repeat its side effects.
 *
 * ── Running in the background ──
 *
 * The execution owns the console stream from the first line. An explicit background
 * request or a successful requestDetach promotes output to a dedicated session record shard.
 * The task joins the same program. Once detached it cannot pause its original turn.
 */
import { z } from "zod";
import { CodeBackgroundTask, defineTool, searchDeferredTools, ToolAccesses } from "operon-agents-core";
import type { ApprovalResponse, ImageContent, NestedCallInterrupt, PendingApprovalInterrupt, Tool, ToolResult, ToolResultContent, ToolRunContext, ToolSchema } from "operon-agents-core";
import { briefOf, renderToolDeclarations, scriptNames } from "./declarations.ts";
import { BACKGROUND_PARAM_DESCRIPTION, CODE_PARAM_DESCRIPTION, DESCRIPTION_PARAM_DESCRIPTION, RUN_CODE_NAME } from "./prompt.ts";
import { ToolCallFailure } from "./runtime.ts";
import type { CodeBinding, CodeRunFailure, CodeRuntime } from "./runtime.ts";

export interface RunCodeLimits {
  /** Wall-clock budget for one program, tool calls included. Default 10 minutes. */
  readonly maxWallMs: number;
  /** Budget for the program's own JavaScript execution. Default 30 s. */
  readonly maxComputeMs: number;
  /** Heap the program may allocate. Default 64 MiB. */
  readonly maxMemoryBytes: number;
  /** Cap on what comes back to the model (logs + return value). Default 32 KiB. */
  readonly maxOutputBytes: number;
  /** Tool calls one program may make. Default 200. */
  readonly maxToolCalls: number;
  /** Tool calls in flight at once; the engine still serializes conflicting ones. Default 8. */
  readonly maxParallel: number;
}

export const DEFAULT_RUN_CODE_LIMITS: RunCodeLimits = {
  maxWallMs: 10 * 60_000,
  maxComputeMs: 30_000,
  maxMemoryBytes: 64 * 1024 * 1024,
  maxOutputBytes: 32 * 1024,
  maxToolCalls: 200,
  maxParallel: 8,
};

/** Durable KV the replay journal lives in — the shape of an extension's `api.state`. */
export interface RunCodeJournalStore {
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface RunCodeToolOptions {
  readonly runtime: CodeRuntime;
  readonly limits?: Partial<RunCodeLimits>;
  /** Disable both starting detached and moving a running program to the background. */
  readonly allowBackground?: boolean;
  /** Tools a program may never call, on top of RunCode itself. */
  readonly exclude?: readonly string[];
  /** The description to advertise. The extension replaces it per request with the declarations rendered in. */
  readonly description: string;
  /**
   * Where a paused program's journal is kept. Without it a nested call that needs an approval
   * nobody can give fails inside the program (the model is told to call that tool directly)
   * instead of pausing the run.
   */
  readonly journal?: RunCodeJournalStore;
}

/** One nested call, as the tool reports it in `details.dispatches` — the durable trace of a program. */
export interface RunCodeDispatch {
  readonly name: string;
  readonly ok: boolean;
  readonly ms: number;
  /** True when the call did not execute this time: its recorded result was replayed after a pause. */
  readonly replayed?: boolean;
}

export interface RunCodeDetails {
  readonly dispatches: readonly RunCodeDispatch[];
  readonly toolCalls: number;
  readonly truncated: boolean;
  readonly error?: CodeRunFailure;
  /** Nested calls answered from the journal after a pause. */
  readonly replayed: number;
  /** The call at which a re-run stopped matching its journal (its program branched differently); later calls ran live. */
  readonly divergedAt?: number;
  /** Present when the program went to the background: the task to read its output from. */
  readonly taskId?: string;
  /** Foreground output retained after exceeding the in-memory threshold. */
  readonly outputAddress?: string;
  /** The foreground result is valid, but a complete output record was not confirmed. */
  readonly outputIncomplete?: true;
  readonly movedToBackground?: boolean;
}

/** What a paused RunCode call saves; the journal itself lives under `journalKey`. */
export interface RunCodeSuspendState {
  readonly version: 1;
  /** Sequence number of the nested call waiting for the answer. */
  readonly pendingCall: number;
  /** The original program input and the engine's private review of the resolved call. */
  readonly pending?: { readonly name: string; readonly args: string; readonly review?: PendingApprovalInterrupt };
  readonly journalKey: string;
}

/** The request a paused program surfaces: the nested call's approval, plus where it sits in the program. */
export interface RunCodeApprovalRequest extends NestedCallInterrupt {
  /** Sequence number of the nested call inside the program. */
  readonly sequence: number;
  /** The model's one-line description of the program. */
  readonly program: string;
}

interface JournalEntry {
  readonly name: string;
  /** The call's arguments as JSON — a replayed call must match on both name and arguments. */
  readonly args: string;
  readonly text: string;
  readonly isError: boolean;
  /** What the call resolved to in the program, when that was not `text` (a tool with an `outputSchema`). */
  readonly value?: unknown;
}

/** Recorded nested calls by sequence number. Holes are calls that never completed (the paused one). */
type Journal = Record<string, JournalEntry>;

const JOURNAL_KEY_PREFIX = "code-mode:journal:";
const PAUSING = "the program is pausing for the user's approval";
const RunCodeInput = z.object({
  code: z.string().describe(CODE_PARAM_DESCRIPTION),
  description: z.string().describe(DESCRIPTION_PARAM_DESCRIPTION),
  run_in_background: z.boolean().optional().describe(BACKGROUND_PARAM_DESCRIPTION),
});
// Reject a stale background request instead of silently running it in the foreground.
const ForegroundInput = RunCodeInput.omit({ run_in_background: true }).strict();

/** How a program run ends, before it is rendered for the model. */
type ProgramOutcome =
  | { readonly kind: "result"; readonly result: ToolResult; readonly isError: boolean; readonly aborted?: boolean; readonly answer?: string }
  | { readonly kind: "paused"; readonly request: RunCodeApprovalRequest; readonly state: RunCodeSuspendState };

export function createRunCodeTool(options: RunCodeToolOptions): Tool {
  const limits: RunCodeLimits = { ...DEFAULT_RUN_CODE_LIMITS, ...options.limits };
  const excluded = new Set([RUN_CODE_NAME, ...(options.exclude ?? [])]);
  return defineTool({
    name: RUN_CODE_NAME,
    description: options.description,
    parameters: options.allowBackground === false ? ForegroundInput : RunCodeInput,
    // The program is what the `auto`-mode judge should read; each nested call is judged on its own.
    toAutoApprovalInput: (args) => args.code,
    resolve(args: z.infer<typeof RunCodeInput>) {
      if (args.description.trim().length === 0) throw new Error("description must not be empty");
      return {
        approvalRule: RUN_CODE_NAME,
        // Control flow, like Agent and Workflow: the program itself has no effect; every tool it
        // calls is authorized on its own as a nested call. So RunCode does not prompt — a deny
        // rule naming it still wins, as for any control-flow tool.
        controlFlow: true,
        // What a program touches is unknown until it runs: serialize it against the rest of the batch.
        accesses: ToolAccesses.all(),
        display: { title: args.description, code: args.code },
        run: (ctx) => execute(args.code, args.description, args.run_in_background === true, ctx),
      };
    },
  });

  async function execute(code: string, description: string, runInBackground: boolean, ctx: ToolRunContext): Promise<ToolResult> {
    const dispatch = ctx.dispatch;
    if (dispatch === undefined) {
      return errorResult("RunCode needs an engine that supports nested tool calls (ToolRunContext.dispatch); this one does not provide it.");
    }
    let pausing = false;
    const response = await ctx.runTask<ProgramOutcome>({
      background: runInBackground,
      detachable: options.allowBackground !== false,
      canDetach: () => !pausing,
      output: {
        kind: "records",
        final: outcome => {
          if (outcome.kind === "paused") return { type: "error", text: "Waiting for approval" };
          if (outcome.aborted) return { type: "error", text: "Stopped" };
          return { type: outcome.isError ? "error" : "result", text: outcome.answer ?? textOf(outcome.result.content) };
        },
      },
      run: attached => runProgram({
        code, description, ctx, dispatch, signal: ctx.signal,
        canPause: () => attached() && options.journal !== undefined,
        onPausing: () => { pausing = true; },
        onLine: line => { ctx.output.tryWrite(line + "\n"); },
      }),
      adapter: ({ wait, stop, outputAddress }) => new CodeBackgroundTask(async () => {
        const outcome = await wait();
        if (outcome.kind === "paused") return { ok: false, stopReason: "Approval unavailable in background" };
        if (outcome.aborted && ctx.signal.aborted) throw new DOMException("Program stopped", "AbortError");
        return { ok: !outcome.isError, result: outcome.answer, ...(outcome.isError ? { stopReason: firstLine(textOf(outcome.result.content)) } : {}) };
      }, description, {
        outputAddress: outputAddress!, environment: ctx.environment, parentAddress: ctx.address,
        toolCallId: ctx.toolCallId, abort: stop,
      }),
    });
    if (response.kind === "detached") {
      const { taskId } = response;
      return {
        content: [
          {
            type: "text",
            text: [
              `Moved to background task ${taskId}${runInBackground ? "" : " by the user"}.`,
              `program: ${description}`,
              "automatic_notification: true",
              "",
              `task_id: ${taskId}`,
              "",
              `next_step: A completion notice arrives automatically. Use BackgroundOutput with task_id ${taskId} for console output and the final result. Do not poll.`,
            ].join("\n"),
          },
        ],
        details: { dispatches: [], toolCalls: 0, truncated: false, replayed: 0, taskId, movedToBackground: true } satisfies RunCodeDetails,
      };
    }
    const outcome = response.value;
    if (outcome.kind === "paused") ctx.suspend({ kind: "approval", display: outcome.request }, outcome.state);
    if (response.outputAddress || response.outputIncomplete) {
      const retention = response.outputIncomplete ? { outputIncomplete: true } : { outputAddress: response.outputAddress };
      return { ...outcome.result, details: { ...outcome.result.details as RunCodeDetails, ...retention } };
    }
    return outcome.result;
  }

  interface ProgramRun {
    readonly code: string;
    readonly description: string;
    readonly ctx: ToolRunContext;
    readonly dispatch: NonNullable<ToolRunContext["dispatch"]>;
    readonly signal: AbortSignal;
    /** Whether an approval nobody can give may pause the run right now (attached, with a journal). */
    readonly canPause: () => boolean;
    readonly onPausing: () => void;
    readonly onLine: (line: string) => void;
  }

  /** One execution of the program: bindings, replay, limits, and the rendering of what came back. */
  async function runProgram(run: ProgramRun): Promise<ProgramOutcome> {
    const { ctx, dispatch } = run;
    const schemas = dispatch.schemas.filter((schema) => !excluded.has(schema.name));
    const dispatches: RunCodeDispatch[] = [];
    const images: ImageContent[] = [];
    const gate = new Gate(limits.maxParallel);
    let calls = 0;

    // ── continuation of a paused program ──
    const resume = continuationOf(ctx);
    const journalKey = resume?.journalKey ?? `${JOURNAL_KEY_PREFIX}${ctx.toolCallId}`;
    const journal = resume ? await options.journal?.get<Journal>(resume.journalKey) : {};
    if (!journal) {
      return { kind: "result", isError: true, result: errorResult("Cannot resume RunCode without its replay journal.") };
    }
    let replaying = resume !== undefined;
    let replayed = 0;
    let divergedAt: number | undefined;
    const inFlight = new Set<Promise<unknown>>();
    let pause: { readonly sequence: number; readonly interrupt: NestedCallInterrupt; readonly pending: RunCodeSuspendState["pending"] } | undefined;
    const pauseController = new AbortController();
    const signal = AbortSignal.any([run.signal, pauseController.signal]);

    const bindings: Record<string, CodeBinding> = {};
    for (const schema of schemas) {
      const name = schema.name;
      const structured = schema.outputSchema !== undefined;
      bindings[name] = async (args) => {
        if (pause !== undefined) throw new ToolCallFailure(name, PAUSING);
        if (run.signal.aborted) throw new ToolCallFailure(name, "the run was aborted");
        calls += 1;
        const sequence = calls;
        if (calls > limits.maxToolCalls) {
          throw new ToolCallFailure(name, `this program has reached its limit of ${String(limits.maxToolCalls)} tool calls`);
        }
        const argsJson = JSON.stringify(args ?? null) ?? "null";

        // Replay: a call the previous run already made returns what it got then. The journal
        // is trusted only while the program keeps making the same calls in the same order; the
        // first mismatch means it branched differently (Date.now(), Math.random()), and from
        // there on everything runs live — announced in the result, never silently.
        if (replaying) {
          const entry = journal[String(sequence)];
          if (entry !== undefined) {
            if (entry.name === name && entry.args === argsJson) {
              replayed += 1;
              dispatches.push({ name, ok: !entry.isError, ms: 0, replayed: true });
              if (entry.isError) throw new ToolCallFailure(name, entry.text);
              return entry.value !== undefined ? entry.value : entry.text;
            }
            replaying = false;
            divergedAt = sequence;
          }
        }

        await gate.enter();
        const started = Date.now();
        try {
          // The call that asked for the approval gets the user's answer; the engine applies it
          // the way a resumed batch applies its answers.
          const answered = resume !== undefined && sequence === resume.pendingCall;
          if (answered && (!replaying || resume.pending?.name !== name || resume.pending.args !== argsJson)) {
            throw new ToolCallFailure(name, "The program changed after the approval request. Request approval again.");
          }
          const promise = dispatch.call(name, args, {
            sequence,
            ...(answered ? { approval: resume.answer, pendingApproval: resume.pending?.review } : {}),
          });
          inFlight.add(promise);
          let result;
          try {
            result = await promise;
          } finally {
            inFlight.delete(promise);
          }
          if (result.interrupt !== undefined && run.canPause()) {
            // Nobody can approve this now. Stop the program here; the run pauses once everything
            // still in flight has settled and been journaled.
            run.onPausing();
            pause ??= { sequence, interrupt: result.interrupt, pending: { name, args: argsJson, review: result.pendingApproval } };
            pauseController.abort();
            throw new ToolCallFailure(name, PAUSING);
          }
          const ms = Date.now() - started;
          const isError = result.isError === true;
          const text = textOf(result.content);
          const value = structured && !isError ? structuredValueOf(result, text) : undefined;
          dispatches.push({ name, ok: !isError, ms });
          journal[String(sequence)] = { name, args: argsJson, text, isError, ...(value !== undefined ? { value } : {}) };
          run.ctx.output.toolCompleted({ name, ok: !isError, ms });
          if (isError) throw new ToolCallFailure(name, text.length > 0 ? text : "the tool reported an error");
          for (const part of result.content) if (part.type === "image") images.push(part);
          return value !== undefined ? value : text;
        } finally {
          gate.leave();
        }
      };
    }

    // The program knows a tool whose name is not an identifier by its script name; the real name
    // still reaches it in brackets, and the nested call goes out under the real name either way.
    const names = scriptNames(schemas.map((schema) => schema.name));
    const result = await options.runtime.run({
      program: run.code,
      bindings,
      aliases: Object.fromEntries([...names].map(([name, script]) => [script, name])),
      globals: { ALL_TOOLS: schemas.map((schema) => ({ name: names.get(schema.name) ?? schema.name, description: briefOf(schema.description) })) },
      functions: { searchTools: async (args) => searchTools(schemas, names, args) },
      limits: {
        maxWallMs: limits.maxWallMs,
        maxComputeMs: limits.maxComputeMs,
        maxMemoryBytes: limits.maxMemoryBytes,
        maxOutputBytes: limits.maxOutputBytes,
      },
      signal,
      onLog: run.onLine,
    });

    if (pause !== undefined && options.journal !== undefined) {
      // Calls that were in flight when the pause hit finish and land in the journal too, so the
      // re-run replays them instead of repeating them.
      await Promise.allSettled([...inFlight]);
      await options.journal.set(journalKey, journal);
      return {
        kind: "paused",
        request: { ...pause.interrupt, sequence: pause.sequence, program: run.description },
        state: { version: 1, pendingCall: pause.sequence, pending: pause.pending, journalKey },
      };
    }
    if (resume !== undefined && options.journal !== undefined) {
      // The program ran to its end: the journal has served its purpose.
      await options.journal.delete(journalKey).catch(() => undefined);
    }

    const details: RunCodeDetails = {
      dispatches,
      toolCalls: calls,
      truncated: result.truncated,
      replayed,
      ...(divergedAt !== undefined ? { divergedAt } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
    };
    const divergence = divergedAt !== undefined
      ? `\n\n[replay note: after an approval this program re-ran and stopped matching its journal at tool call ${String(divergedAt)}; calls before it were not repeated, calls from it on ran live]`
      : "";
    if (result.error !== undefined) {
      const where = result.error.line !== undefined ? ` at line ${String(result.error.line)}` : "";
      const hint = getHint(result.error);
      const captured = result.logs.length > 0 ? `\n\nLogs:\n${result.logs.join("\n")}` : "";
      return {
        kind: "result",
        isError: true,
        aborted: result.error.kind === "abort",
        answer: `RunCode failed (${result.error.kind}${where}): ${result.error.message}${hint}${divergence}`,
        result: {
          content: [{ type: "text", text: `RunCode failed (${result.error.kind}${where}): ${result.error.message}${hint}${captured}${divergence}` }],
          isError: true,
          details,
        },
      };
    }
    // The return value is the answer, so it leads; console lines follow under their own heading.
    const value = renderValue(result.value);
    const logs = result.logs.join("\n");
    let text = value.length > 0 && logs.length > 0
      ? `${value}\n\nLogs:\n${logs}`
      : value.length > 0 ? value : logs.length > 0 ? logs : calls === 0 && isOnlyFunction(run.code) ? NOTHING_RAN : "(RunCode completed with no output)";
    if (result.truncated) {
      text += `\n\n[output cut at ${String(limits.maxOutputBytes)} bytes; summarize inside the program instead of returning raw data]`;
    }
    return { kind: "result", isError: false, answer: value + divergence, result: { content: [{ type: "text", text: text + divergence }, ...images], details } };
  }
}

/** The saved state and the user's answer when this call is the re-run of a paused one. */
function continuationOf(ctx: ToolRunContext): (RunCodeSuspendState & { readonly answer: ApprovalResponse }) | undefined {
  const resumed = ctx.resumed;
  if (resumed === undefined) return undefined;
  const state = resumed.state;
  if (!isRecord(state) || state.version !== 1 || typeof state.pendingCall !== "number" || typeof state.journalKey !== "string") {
    throw new Error("Invalid RunCode continuation.");
  }
  return { version: 1, pendingCall: state.pendingCall, pending: state.pending as RunCodeSuspendState["pending"], journalKey: state.journalKey, answer: approvalOf(resumed.answer) };
}

/** The answer as an `ApprovalResponse`; anything else counts as a rejection, never an approval. */
function approvalOf(answer: unknown): ApprovalResponse {
  if (isRecord(answer) && (answer.decision === "approved" || answer.decision === "rejected" || answer.decision === "cancelled")) {
    return {
      decision: answer.decision,
      ...(answer.scope === "session" ? { scope: "session" as const } : {}),
      ...(typeof answer.feedback === "string" ? { feedback: answer.feedback } : {}),
    };
  }
  return { decision: "rejected", feedback: "the answer to the approval request was not an approval response" };
}

const SEARCH_DEFAULT_LIMIT = 5;
const SEARCH_MAX_LIMIT = 20;

/**
 * The program's `searchTools(query)`: the full declarations of the tools that best match, by the
 * same keyword search SearchTool uses — how a program reaches a tool the description had no room
 * to declare without guessing its arguments. Each match carries the same `name` and `description`
 * an `ALL_TOOLS` entry has, plus its `declaration`: a model that learned one shape uses the other.
 */
function searchTools(schemas: readonly ToolSchema[], names: ReadonlyMap<string, string>, args: unknown): Array<{ readonly name: string; readonly description: string; readonly declaration: string }> {
  const request = typeof args === "string" ? { query: args, limit: undefined } : isRecord(args) && typeof args.query === "string" ? { query: args.query, limit: args.limit } : undefined;
  if (request === undefined) throw new Error('searchTools takes a query string, or { query, limit }');
  const limit = typeof request.limit === "number" && Number.isFinite(request.limit)
    ? Math.min(SEARCH_MAX_LIMIT, Math.max(1, Math.floor(request.limit)))
    : SEARCH_DEFAULT_LIMIT;
  const byName = new Map(schemas.map((schema) => [schema.name, schema]));
  return searchDeferredTools(request.query, schemas, limit).flatMap((name) => {
    const schema = byName.get(name);
    if (schema === undefined) return [];
    // One member of `declare const tools`, de-indented to stand on its own.
    const declaration = renderToolDeclarations([schema], { descriptions: "full", scriptNames: names }).replace(/^ {2}/gm, "");
    return [{ name: names.get(name) ?? name, description: briefOf(schema.description), declaration }];
  });
}

/** At most `size` callers inside at once; the rest wait their turn in order. */
class Gate {
  private inside = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly size: number;
  constructor(size: number) {
    this.size = size;
  }
  async enter(): Promise<void> {
    if (this.inside < this.size) {
      this.inside += 1;
      return;
    }
    // The leaver hands its place over, so `inside` already counts whoever wakes here.
    await new Promise<void>((resolve) => this.waiting.push(resolve));
  }
  leave(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.inside -= 1;
  }
}

function textOf(content: ToolResultContent): string {
  return content
    .filter((part): part is Extract<ToolResultContent[number], { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("");
}

/**
 * What a call to a tool with an `outputSchema` resolves to: its structured result. A server that
 * declares the schema but sends only text usually sends that JSON as the text (the MCP spec asks
 * for it, for older clients), so parse it; anything else stays text rather than being lost.
 */
function structuredValueOf(result: ToolResult, text: string): unknown {
  if (result.structured !== undefined) return result.structured;
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      // Not JSON after all: the text is all there is.
    }
  }
  return text;
}

/** A pointer for failures that usually mean the program guessed a shape instead of reading it. */
function getHint(error: CodeRunFailure): string {
  if (error.kind !== "exception" || !/cannot read propert/i.test(error.message)) return "";
  return "\n\nHint: a value the program read a property from was undefined or null. Use the field names the declarations (or a searchTools result) give, rather than guessing them; console.log the value first if its shape is unclear.";
}

const NOTHING_RAN = "Nothing ran: the program only defines a function and never calls it, so no tool was called and nothing was checked or changed. `code` is already the body of an async function. Send the statements themselves, without the surrounding `async () => { … }`, and `return` the result.";

/** Whether the whole program is one function that nothing calls: `async () => { … }`. */
function isOnlyFunction(code: string): boolean {
  const program = code.replace(/^(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)+/, "");
  return /^(?:return\s+)?\(?\s*(?:async\b\s*)?(?:function\b|\([^()]*\)[^=]*=>|[\w$]+\s*=>)/.test(program) && /\}\s*\)?\s*;?\s*$/.test(program);
}

function renderValue(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2) ?? "";
}

function firstLine(text: string): string {
  return text.split("\n", 1)[0] ?? text;
}

function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
