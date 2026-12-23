# operon-code-mode

Code Mode for [operon-agents](https://github.com/nickqiaoo/operon-agents): the model writes a
TypeScript program that calls its tools, and one `RunCode` call does what would otherwise take a
model round-trip per tool call.

It does two jobs, chosen by `hide`:

```ts
import { createHarness } from "operon-agents";
import { codeMode } from "operon-code-mode";

// Default (`hide: "catalog"`): a large MCP catalog stays out of the context of any model that
// cannot defer tools natively; programs reach it instead. Does nothing where nothing needs hiding.
createHarness({ config: { defaults: { model } }, extensions: [codeMode()] });

// Orchestration (`hide: "none"`): RunCode beside every tool, for work that takes many calls.
createHarness({ config: { defaults: { model } }, extensions: [codeMode({ hide: "none" })] });
```

Use the same `extensions` option on `createServerHarness`. A multi-tenant Managed
worker runs the program in the foreground, with the current session's tools,
permissions and journal. It needs no local project directory or background log.
Use `codeMode({ hide: "none" })` to offer `RunCode` even when the model supports
native tool search or the session has no MCP catalog.

For orchestration: instead of `Read a.ts` → `Read b.ts` → `Read c.ts` → `Grep …`, four round-trips each dragging its
result back into context, the model writes:

```ts
const files = ["a.ts", "b.ts", "c.ts"];
const texts = await Promise.all(files.map((path) => tools.Read({ path })));
const hits = files.filter((_, i) => texts[i].includes("TODO"));
return { hits };
```

and gets `{ hits: [...] }` back — one call, only the curated result in context.

## What the model sees

`RunCode` takes `{ code, description }`. Its description is the prompt: when to write a program
and when not to, how to write one, and — rendered per request from the tools the request actually
carries — a `declare const tools: { … }` block so the model programs against exactly what this
turn can call:

```ts
declare const tools: {
  /** Reads a file from the local filesystem. */
  Read(args: { path: string; line_offset?: number; n_lines?: number }): Promise<string>;
  /** Executes a bash command … */
  Bash(args: { command: string; timeout?: number; … }): Promise<string>;
  mcp__github__list_issues(args: { state: "open" | "closed" }): Promise<{ issues: { number: number; title: string }[] }>;
};
declare class ToolCallError extends Error { readonly toolName: string; }
declare const ALL_TOOLS: ReadonlyArray<{ name: string; description: string }>;
declare function searchTools(query: string | { query: string; limit?: number }): Promise<Array<{ name: string; description: string; declaration: string }>>;
```

A call resolves to the tool's text output — or, for a tool whose schema declares an
`outputSchema` (an MCP tool that declares one), to its structured result (`ToolResult.structured`,
the MCP `structuredContent`), typed from that schema as above. The model still reads the text;
only the program gets the object. A failed call throws a catchable `ToolCallError`; reading a
tool that does not exist throws at once, naming the close matches.

A tool whose name is not an identifier is declared under its script name, `-` (and any other
character an identifier cannot have) turned into `_`: `mcp__github__list-issues` is
`tools.mcp__github__list_issues`, since `tools.mcp__github__list-issues(…)` would parse as a
subtraction. The real name still works in brackets, and the nested call runs under it. A script
name that would collide with another tool's name is not given.

What the program `return`s comes back first, then its `console.log` lines under `Logs:`, all under
a byte cap. `searchTools` returns the tools that best match a query — the same keyword search
SearchTool uses — each with the `name` and `description` an `ALL_TOOLS` entry has plus its full
`declaration`, for a tool the description does not declare.

## Many tools, any model: `hide: "catalog"` (the default)

A model whose provider can add tools mid-conversation keeps a large MCP catalog behind SearchTool
(deferred loading). Every other model would get every tool up front, and a few MCP servers are
enough to fill its context. The default, `hide: "catalog"`, is the fallback for those:

- When the request carries SearchTool, the model defers natively: RunCode is withheld and nothing
  else changes.
- Otherwise the catalog tools (`catalogTools`, MCP tools by default) leave the request. RunCode's
  description declares as many of them as fit in `catalogBudget` estimated tokens — picked
  round-robin across MCP servers, cheapest first, so one big server cannot crowd out the rest —
  and says how many it left out. The model looks those up with `searchTools` in one program and
  calls them in the next; what the search returned stays in the transcript.
- Built-in tools stay directly callable; with no catalog tools in the request, RunCode is withheld.

## Where the program runs, and what it can reach

The program runs in [QuickJS](https://bellard.org/quickjs/) (the quickjs-ng fork) compiled to
WebAssembly, loaded into the agent process. That is a complete ES2023 engine — classes,
generators, `Promise.all`, the standard library — with none of Node on the other side: there is
no `require`, `process`, `fetch`, filesystem or timer to reach, because they do not exist there.
The only way out is `tools.*`.

Every `tools.X(args)` is a **nested tool call** the engine runs through its own pipeline
(`ToolRunContext.dispatch`): the prepare hook, plan resolution, authorization, execution, the
finalize hook. Permissions, user hooks and the `Environment` apply exactly as for a direct call. This
is what makes Code Mode safe to enable where Bash runs inside E2B or under os-sandbox: the program
never runs on the host's behalf, only the tools do, where they always did.

Limits are enforced by the engine — a heap cap and an interrupt handler for a hot loop — plus a
wall clock for a program merely waiting on tools, a cap on tool calls per program and on calls in
flight, and the output cap. Each run gets a fresh runtime, torn down afterwards: nothing survives
between programs.

## Pausing for an approval

With a live approver (a terminal, a chat window answering prompts), a nested call that needs an
approval simply waits for the answer, like a direct call — and is announced first: its
`tool.call.started` (carrying `parentToolCallId`) is published before the approver is asked, so a
client already has the call to hang the approval on. With none — a server, a session the user
comes back to tomorrow — the program **pauses**: RunCode records every nested call that already
ran in a journal (the extension's durable state), and suspends the run with the approval request.
The pending item is an input request whose `request.kind` is `"approval"`; its `display` carries the
nested call's tool, approval rule and position in the program (`RunCodeApprovalRequest`). Answer it
with an approval response:

```ts
await session.respond({ [pending.approvalId]: { kind: "input", data: { decision: "approved" } } });
```

Managed clients receive an `agent.tool_use` with `evaluated_permission: "ask"`
for the nested tool. Send a `user.tool_confirmation` with that event's `id` as
`tool_use_id`. Each further approval gets a new event ID.

The program then runs again from the top — possibly in another process — with calls found in the
journal answered from it (not re-executed), the call that asked dispatched with the user's answer
(a rejection reaches the program as a `ToolCallError`), and the rest running live. The result's
`details.replayed` counts the replayed calls. A program that branches on `Date.now()` or
`Math.random()` may stop matching its journal on the re-run; from that call on everything runs live
and the result says so (`details.divergedAt`). An answer applies only to the
reviewed call. A changed replay path, input or MCP schema cannot reuse it.
The check uses the schema returned by the MCP client. The bundled HTTP
client drops a tool's custom top-level `version` field, so changing that
field alone will not invalidate a pending approval.

One thing a program still cannot do is ask the user a question: a tool that suspends for input
(`AskUserQuestion`) fails inside a program with a message telling the model to call it directly.

## Background execution

The extension checks `api.canRunLocalTasks` when it opens each session. Local
sessions normally support both forms of background execution. Managed
multi-tenant sessions and the default server harness omit the background
parameter and detach action. A stale background request fails before the program runs.

Use `run_in_background: true` to request admission before the program starts.
To move a running program, retain its `tool.detachable` event and call
`await session.background?.requestDetach(event.toolCallId, event.executionId)`.
Wait for `moved: true` before showing the background task. A pending approval
keeps the program attached. A detached program cannot pause its original turn.

Console lines and nested call summaries stream as `tool.progress` stdout.
A detachable program keeps up to 64 KiB in memory. A larger program or a
transfer starts a dedicated `code-run:<uuid>` shard in `SessionStore`.
The transfer waits for the already emitted prefix. New events follow it in
order. A small foreground execution creates no shard. After a spill, foreground
completion allows 250 ms for the final flush. The result details include
`outputAddress` once the store confirms the stream, or `outputIncomplete`
if confirmation fails or takes longer.

The `code_output` records contain console text, nested tool names, duration
and success, and the final return value or error. Nested arguments and tool
payloads stay out of these summaries. Approval replay uses its own journal.
A resumed attempt gets a new output address. No log file is needed in the
execution environment.

The receipt names the task. The model uses `BackgroundOutput({ task_id })`
and passes `next_cursor` as `cursor` for the next page. A host can open
`await session.background.outputSource(taskId)` to preview or follow the
same records. The default 32 KiB runtime limit still applies to the captured
return value and the model's log preview. The console stream reaches the
output writer before preview truncation. Text is cut at UTF-8 boundaries.
`outputIncomplete` reports a storage failure even when the program succeeded.
File-backed RunCode records from older versions are not loaded.

## Measuring it

`pnpm --filter operon-code-mode evals` runs a small suite against a real model (credentials in the
environment): each task twice, with and without the extension, measuring model calls, tokens,
whether the model reached for `RunCode`, and whether the answer was right. `--update-baseline`
records the run; later runs fail on a regression. `evals:selftest` checks the plumbing offline.

## Options

```ts
codeMode({
  hide: "catalog",         // which tools only a program can reach:
                           // "catalog" (default): the catalog, unless the model defers natively (above)
                           // "none": nothing — RunCode beside every tool (orchestration)
                           // "all": everything but DEFAULT_DIRECT_TOOLS + directTools
  directTools: [],         // under "all" and "catalog", extra tools never hidden
  catalogTools: (schema) => schema.name.startsWith("mcp__"), // under "catalog", what the catalog holds
  catalogBudget: 2000,     // under "catalog", estimated tokens for the declared slice
  exclude: [],             // tools a program may never call (still callable directly)
  descriptions: "brief",   // detail in the declarations under "none"/"all"; "full" by default under "all"
  limits: {
    maxWallMs: 600_000,    // one program, tool calls included
    maxComputeMs: 30_000,  // the program's own JavaScript
    maxMemoryBytes: 64 * 1024 * 1024,
    maxOutputBytes: 32 * 1024,
    maxToolCalls: 200,
    maxParallel: 8,        // in flight at once; conflicting calls still serialize
  },
  runtime: createQuickJSRuntime(), // or anything implementing CodeRuntime
})
```

## Observing a program

Nested calls emit the ordinary `tool.call.started` / `tool.progress` / `tool.result` events with a
`parentToolCallId` naming the `RunCode` call, so a UI can nest them. They have no message of their
own and do not replay from history; the durable trace is the `RunCode` result's `details`:
`{ dispatches: [{ name, ok, ms }], toolCalls, truncated, error? }`.

## License

MIT
