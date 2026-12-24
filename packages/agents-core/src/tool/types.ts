import type { ImageContent, TextContent, ToolSchema } from "../protocol/index.ts";
import type { ApprovalResponse } from "../permission/types.ts";
import type { PendingApprovalInterrupt } from "../conversation/types.ts";
import type { ToolAccesses } from "./access.ts";
import type { Environment } from "./environment.ts";
import type { BackgroundSpawner } from "./background.ts";
import type { BackgroundTask } from "./background-task.ts";
import type { QuestionResponder } from "./questions.ts";

export type { ToolAccesses, ToolResourceAccess, ToolFileAccess } from "./access.ts";

export interface ToolDisplay {
  readonly title?: string;
  readonly detail?: string;
  readonly [key: string]: unknown;
}

export interface ToolUpdate {
  readonly kind: "stdout" | "stderr" | "progress" | "status" | "custom";
  readonly text?: string;
  readonly percent?: number;
  readonly customKind?: string;
  readonly customData?: unknown;
}

/** Status and structured progress are transient. Console writes and tool completion summaries can also produce session records. */
export type ToolProgress = Omit<ToolUpdate, "kind"> & { readonly kind: "progress" | "status" | "custom" };

export interface ToolOutput {
  /** Await when the producer can yield to storage. Text is emitted verbatim, including line breaks. */
  write(text: string, stream?: "stdout" | "stderr"): Promise<void>;
  /** For synchronous producers. False means the output stream closed or could not be fully retained. */
  tryWrite(text: string, stream?: "stdout" | "stderr"): boolean;
  /** Record the outcome of a nested tool without storing its arguments or payload. */
  toolCompleted(event: { name: string; ok: boolean; ms: number }): void;
  progress(event: ToolProgress): void;
}

export type ToolResultContent = (TextContent | ImageContent)[];

/**
 * What a suspending tool wants from the user — the user-facing half of a durable
 * mid-execution interrupt (`ToolRunContext.suspend`). Surfaced to the caller on the
 * paused run's pending list; the private continuation `state` travels separately.
 */
export interface ToolInputRequest {
  /** Discriminator for renderers, e.g. "question" | "oauth" | app-defined. */
  readonly kind?: string;
  /** Renderable payload (question items, an auth URL, a plan preview, …). */
  readonly display?: unknown;
}

/** Continuation of a previously suspended call, present on its re-run. */
export interface ToolResumeContext {
  /** The state passed to `suspend` (a JSON snapshot), if any was given. */
  readonly state?: unknown;
  /** The caller's answer from `Runner.resume`. Always delivered: an unanswered
   *  suspended call is re-parked by the framework instead of being re-run. */
  readonly answer: unknown;
}

export interface ToolResult<Details = unknown> {
  readonly content: ToolResultContent;
  /**
   * The result as plain JSON data, conforming to the tool's `schema.outputSchema` (an MCP tool's
   * `structuredContent`). The model reads `content`; a program calling the tool (Code Mode)
   * receives this value instead of the text.
   */
  readonly structured?: unknown;
  readonly details?: Details;
  readonly isError?: boolean;
  readonly stopTurn?: boolean;
}

/**
 * The call identity + execution surface shared by the resolve phase and the run phase of
 * one tool call. New fields needed by both phases belong here, not on both subtypes.
 */
export interface ToolContextBase<TContext = unknown> {
  readonly turnId: string;
  readonly toolCallId: string;
  /**
   * Names this one call within its session and `address`. `toolCallId` is the provider's, and some
   * providers use the same one again in a later step. A paused call that runs again keeps its
   * `invocationId`, so it can key work that must happen once.
   */
  readonly invocationId: string;
  readonly signal: AbortSignal;
  readonly environment: Environment;
  /**
   * Name of the environment this call runs in. Set only in a session with more than one
   * environment, and only for an {@link Tool.environmentScoped} tool — `environment` is then the
   * instance the call's `target` named (or the frame's home one).
   */
  readonly environmentName?: string;
  /**
   * The host's application context for this run — `RunOptions.context` (or the Harness
   * session's), the same value `instructions` and guardrails receive. Runtime-only: never
   * journaled. Typed by the tool author's declaration, not checked: a tool written for one
   * context shape must not be handed to a run that passes another.
   */
  readonly context?: TContext;
  /**
   * Journal address of the frame running this call — `main` for the root agent, `main/<agentId>`
   * for a subagent. It is the frame's identity: what `agent.started`/`agent.ended` events carry,
   * and what `Session.steerTo` addresses. A tool that coordinates between agents needs it to know
   * which one it is running inside.
   */
  readonly address?: string;
}

/**
 * Run another tool from inside a running tool, through the same pipeline a model-issued call
 * takes — prepare hook, plan resolution, authorization, execution, finalize hook — so a program
 * the model wrote (Code Mode) cannot reach a tool without the permissions and hooks a direct
 * call would face. The loop hands one to every tool run; a hand-built context may omit it.
 */
export interface NestedToolDispatcher {
  /** Schemas of every tool the calling step can execute: the full registry, deferred ones included. */
  readonly schemas: readonly ToolSchema[];
  /**
   * Run `name` with `args`. Resolves to the tool's result; an unknown, denied or failed call is
   * an error RESULT (`isError: true`), never a rejection. An approval the call needs is asked in
   * place when the run has a live approver; the promise waits for the answer. A call that would
   * pause the run — an approval with no live approver, a tool that suspends for input — comes back as an
   * error result: a nested call cannot park the turn. For the approval case the result carries
   * `interrupt`, so a caller able to pause ITSELF (`ToolRunContext.suspend`) can, and later
   * re-issue the same call with the user's answer in `options.approval`.
   */
  call(name: string, args: unknown, options?: NestedCallOptions): Promise<NestedCallResult>;
}

export interface NestedCallOptions {
  /** Original position in a replayable program, including calls skipped by its journal. */
  readonly sequence?: number;
  /** Private snapshot returned alongside the interrupt, for the engine to revalidate on resume. */
  readonly pendingApproval?: PendingApprovalInterrupt;
  /**
   * The user's answer to the approval this same call reported earlier (`interrupt`). Applied
   * exactly as a resumed batch applies its answers — recorded for audit, then honoured — so a
   * rejection blocks the call and an approval runs it without asking again.
   */
  readonly approval?: ApprovalResponse;
}

/** An approval a nested call needs and cannot obtain in place: what to ask the user. */
export interface NestedCallInterrupt {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly approvalRule: string;
  readonly policyName?: string;
  readonly display?: unknown;
}

export type NestedCallResult = ToolResult & {
  readonly interrupt?: NestedCallInterrupt;
  /** Kept in the caller's private continuation, separate from the public prompt. */
  readonly pendingApproval?: PendingApprovalInterrupt;
};

export interface TaskWork<T> {
  /** Joins the original execution, including its output drain. */
  wait(): Promise<T>;
  stop(): void;
  readonly outputAddress?: string;
}

export interface ToolTaskOptions<T> {
  /** Explicit background requests must be admitted before run() is invoked. */
  readonly background?: boolean;
  readonly detachable?: boolean;
  /** Asked at the moment of transfer. "input" says the call is waiting for the user's answer. */
  readonly canDetach?: () => boolean | "input";
  /** Offer the transfer to the user only after this long: a call that returns at once must not
   *  flash an affordance nobody can act on. Default: immediately. */
  readonly offerAfterMs?: number;
  /**
   * How long the call may hold the turn, and what happens then: "stop" aborts `run`'s signal,
   * "detach" moves the work to the background (and keeps waiting if it cannot), "detach-or-stop"
   * stops it when it cannot be moved. Dropped once the work is in the background.
   */
  readonly deadline?: { readonly ms: number; readonly then: "stop" | "detach" | "detach-or-stop" };
  /** An existing task adapter supplies the authoritative file, conversation or journal. */
  readonly output: { readonly kind: "existing" } | {
    readonly kind: "records";
    readonly thresholdBytes?: number;
    /** Append only the final answer, not a second copy of the streamed logs. */
    readonly final?: (value: T) => { type: "result" | "error"; text: string };
  };
  /** `signal` stops this work: the call was aborted, its deadline passed, or its task was stopped.
   *  Unlike an aborted call, work stopped by its deadline is waited for until it settles. */
  readonly run: (attached: () => boolean, signal: AbortSignal) => Promise<T>;
  readonly adapter: (work: TaskWork<T>) => BackgroundTask;
}

export type ToolTaskResponse<T> =
  | { kind: "completed"; value: T; timedOut?: true; outputAddress?: string; outputIncomplete?: true }
  | { kind: "detached"; taskId: string; reason: "background" | "requested" | "timeout" };

export interface ToolRunContext<TContext = unknown> extends ToolContextBase<TContext> {
  readonly output: ToolOutput;
  readonly runTask: <T>(options: ToolTaskOptions<T>) => Promise<ToolTaskResponse<T>>;
  readonly background?: BackgroundSpawner;
  /** Run other tools through the full pipeline (see {@link NestedToolDispatcher}). */
  readonly dispatch?: NestedToolDispatcher;
  /**
   * Client channel for interactive questions (AskUserQuestion). Absent — or present
   * without `requestQuestion` — when the connected client cannot render questions;
   * tools must then fall back to asking in their text response.
   */
  readonly responder?: QuestionResponder;
  /**
   * Suspend this call durably: `state` (JSON-serializable, keep it small — spill big
   * data to your own storage and save a reference) is persisted with the interruption,
   * `request` is surfaced to the caller, and the whole run pauses. After the caller
   * answers via `Runner.resume`, this call re-runs with `resumed` populated. Note the
   * re-run repeats `resolve()` and everything in `run` before the suspend point — keep
   * side effects idempotent up to the saved state. Never returns.
   */
  readonly suspend: (request: ToolInputRequest, state?: unknown) => never;
  /** Present when this call is the re-run of a previously suspended call. */
  readonly resumed?: ToolResumeContext;
  /** The call was made by another running tool (through its `dispatch`), not by the model. */
  readonly nested?: boolean;
}

export interface ToolPlan {
  readonly approvalRule: string;
  readonly matchesRule?: (ruleArgs: string) => boolean;
  readonly accesses?: ToolAccesses;
  readonly display?: ToolDisplay;
  readonly stopBatchAfterThis?: boolean;
  readonly handoff?: { readonly targetAgentName: string };
  readonly controlFlow?: boolean;
  readonly run: (ctx: ToolRunContext) => Promise<ToolResult>;
}

export interface ToolResolveContext<TContext = unknown> extends ToolContextBase<TContext> {}

/** Derived from live execution resources. Never stored in the session configuration. */
export interface ExecutionPolicy {
  readonly localTasks: boolean;
  readonly commands: "local" | "remote" | "foreground";
  readonly subagents: "local" | "managed" | "disabled";
  readonly backgroundAgents: boolean;
}

export interface Tool {
  /** @internal Builtins may select their own schema and validator for this execution. */
  forExecution?(policy: ExecutionPolicy): Tool | undefined;
  readonly schema: ToolSchema;
  /**
   * The tool works on `ctx.environment` (files, commands), so in a session with several
   * environments it can be pointed at any of them. The framework then adds an optional `target`
   * parameter to its schema, resolves it before the tool sees the arguments (the tool never
   * receives `target`), and hands `resolve` and `run` that environment. Ignored — no parameter
   * added, nothing changes — when the session has one environment.
   */
  readonly environmentScoped?: boolean;
  resolve(args: unknown, ctx: ToolResolveContext): ToolPlan | Promise<ToolPlan>;
  /**
   * Compact, security-relevant projection of this tool call for the `auto`-mode judge
   * (and for the prior tool calls it reconstructs from the transcript). Examples: the
   * `command` for Bash, `"path: <new content>"` for Write/Edit. Return `""` to declare
   * the call has no security relevance — the judge then skips it (allow, and omit it
   * from the transcript). When omitted, the judge falls back to a generic projection of
   * the arguments.
   */
  toAutoApprovalInput?(args: unknown): unknown;
}
