# operon-agents

Public SDK entrypoint for building agents.

```ts
import { Agent, ChatModel, defineTool } from "operon-agents";
import { Runner, Session } from "operon-agents/advanced";
```

Use `operon-agents` from applications. `operon-agents-core` is the lower-level
engine package.

Focused subpaths are available for larger capability areas:

```ts
import { TransportMCPServer } from "operon-agents/mcp";
import { bashTool, readTool } from "operon-agents/tools";
import { OTelTracingProcessor } from "operon-agents/tracing";
```

## Working with background agents

When a configured agent can launch a background subagent, give the child a name with
`Agent({ name: "flights", description: "Find flights", prompt, run_in_background: true })`.
During its run, `AgentSend({ to: "flights", message: "Morning only" })` adds instructions at the
next step boundary. Set `mode: "follow_up"` to wait for the next turn. Both messages are
delegations and cannot grant user consent. Resume a finished child with `Agent({ resume: "flights",
description, prompt })`. `BackgroundList` enumerates this conversation's active tasks.
Set `active_only: false` to include their recent results.

## Deployment and session lifecycle

```ts
import { createLocalHarness, createServerHarness } from "operon-agents";

const local = await createLocalHarness({ homeDir, config });
const chat = await local.sessions.create();

const server = await createServerHarness({
  config: { defaults: { model } },
  infrastructure: () => ({ sessionRepository }),
  resolveBindings: ({ session }) => ({
    mcpCredentials: createCredentialProvider(session.userId),
  }),
});

// Bind a fresh view to the identity verified by the host for this request.
const sessions = server.sessions.asUser(authenticatedUserId);
const conversation = await sessions.create();
const history = await sessions.messages(conversation.id);
```

The unbound manager is for trusted host operations. The user view filters loaded sessions,
catalog queries, transcripts and changes. A fork keeps the same user ID. The server preset
requires a user ID even without a resolver and uses a fileless environment, HTTP MCP and
committed event publication. Extensions run as trusted host code and receive the current
`userId` on the session API and event contexts.

`resolveBindings({ session, config, operation, origin, source, signal })` runs on creation,
cold restore and fork. It sees a read-only snapshot of the effective configuration and returns
`SessionBindings` directly. Its keys override per-call `bindings`. Each distinct `release`
callback runs once on close or failed assembly. Attaching to a loaded session reuses its bindings.
Pass persistent settings through `config.defaults` or `config` on create and fork. Both the
effective session configuration and the harness policy are deeply read-only.
`sessions.resume(id, {})` behaves like `sessions.resume(id)`. Supply `bindings` or
`replaceConfig` only when the instance is unloaded. A successful
`sessions.resume(id, { replaceConfig })` replaces the saved setup while retaining runtime
model, thinking and permission mode settings that the replacement omits.
Use `sessions.get(id)` for a live lookup. Each read of `sessions.loaded` returns a snapshot
of the instances visible to that caller. Both exclude opening and closing sessions.
Await `sessions.close(id)` when you need to know that all release callbacks have finished.

When upgrading, move Harness shortcuts to `harness.sessions`. For example, use
`harness.sessions.create()`, `harness.sessions.resume(id)` and `harness.sessions.onOpened(listener)`.
Iterate `harness.sessions.loaded.values()` to visit all open sessions.

| Operation | Effect |
| --- | --- |
| `sessions.get(id)`, `sessions.loaded` | Inspect live instances |
| `sessions.list()`, `sessions.summary(id)`, `sessions.messages(id)` | Read without waking a session |
| `sessions.resume(id)` | Join a live session or reconstruct it from storage |
| `session.tryUnload()` | Close a quiet runtime and return true, or leave it running and return false |
| `sessions.close(id)` | Explicitly close the runtime and retain its history |
| `sessions.delete(id)`, `sessions.restore(id)` | Soft-delete or restore the record |
| `harness.close()` | Close sessions and release shared services |

Disk-backed sessions share one state snapshot during assembly. Writes invalidate the
snapshot and opening the next session starts fresh. Local skill scans with more than
32 tracked paths reuse their validation for 100 ms across a burst of session opens.

Local idle eviction is opt-in via `createLocalHarness({ sessionIdleTimeoutMs: 300_000 })`.
A host with its own cache can call `tryUnload()` directly. Running work, queued input, live
background tasks and held session boundaries prevent eviction. A stored interruption can
resume after unloading. Sessions with caller-supplied per-open bindings stay loaded.
Supply runtime dependencies through `resolveBindings` on every open to enable automatic eviction.

Local cron uses one scheduler and `<homeDir>/cron.json` per harness. A due job can reopen a
closed session. The registry saves a delivery ID before enqueue. On restart the scheduler
checks the session journal, requeues outstanding messages and skips consumed or discarded
deliveries. Confirmation covers the message entering the conversation. It does not guarantee
completion of a model call or tool execution. Deleting a session cancels its jobs. Restore
and fork do not recreate cancelled jobs. Legacy jobs move from session state when the original
session first opens. The first scheduler to acquire the home directory owns it until
Harness shutdown. Other Harness instances log a warning and open without cron. Restart
one after the owner exits to take over. A custom `cronExtension()`
on a bare harness keeps jobs in memory unless supplied with a `CronPersistence` adapter.

### Instructions that change

The system prompt is the front of every request, so changing it makes the provider process the
whole conversation again instead of reading it from its cache. `instructionUpdates` decides what a
restored conversation does when `appendSystemPrompt`, an AGENTS.md file or the date is no longer
what it started with:

| Value | System prompt | The model learns of the change |
|---|---|---|
| `append` (default) | Stays as it was until the next compaction | At once, from a message after the user's |
| `replace` | Changes at once, at the price of one uncached request | At once |
| `keep` | Stays as it was until the next compaction | After the next compaction |

Text that belongs to the host rather than to one session goes into the harness defaults. They are
not stored with a session, so every open runs on the current text:

```ts
createHarness({ config: { defaults: { model, appendSystemPrompt: currentHouseRules() } } })
```

A session's own `appendSystemPrompt` is stored with it and replaces the default. An empty string
leaves the default out.

The parts are compared by content, and only the ones that differ from what the model last read are
repeated. A file that could not be read keeps its earlier copy. The agent's own instructions are not
held back: another agent, or a new version of its text, applies at once. Only the framework's builtin
template waits for the next compaction. An edit made while a session
is loaded is picked up by its next compaction or open.

### Tools and the prompt cache

The tools also come before the conversation. A session stores the definitions its requests carry,
and later requests repeat them:

- While an MCP server is connecting, down or waiting for authorization, its tools stay in the
  request. A call returns the reason. The same holds for a tool a connected server no longer offers.
- A definition that changed is sent as it was. If a call fails, the result includes the parameters
  the tool takes now.
- New tools are added at the end, which costs one uncached request.
- A tool that you removed, disabled or filtered out is dropped at once.
- A compaction, or another system prompt, starts over with the tools as they are.

Models that can take tools in the middle of a conversation do not need this for MCP tools, which
`SearchTool` loads there. A message tells them when tools are away for now, removed or back.

An http MCP server that drops is retried 5 times over about half a minute. After that, and for an
stdio server, call `session.mcp.reconnect(name)`.

A `ToolProvider` of your own gets the same treatment by implementing `whyMissing(name)`.

`Agent` and `Workflow` do not name the agent types they can start. A message lists them, later ones say which were added, changed or removed, and the
full list comes again after a compaction. The tools change only when the first type appears or the
last one goes.

## Tool output and background execution

Use `ctx.output` in a tool's `execute` or `plan.run`. The tool API has removed
`onUpdate`. Return the final value as usual so structured data, images and the
result hook keep working.

```ts
const report = defineTool({
  name: "report",
  description: "Generate a report",
  parameters: z.object({}),
  async execute(_args, ctx) {
    ctx.output.progress({ kind: "status", text: "Collecting rows" })
    await ctx.output.write("Collected 50 rows\n")
    ctx.output.progress({ kind: "progress", percent: 100 })
    return "Report ready"
  },
})
```

`write(text, stream)` emits verbatim text. The stream defaults to `"stdout"` and
also accepts `"stderr"`. Supply line breaks and await each write. A synchronous
callback can use `tryWrite` and check the boolean it returns. A false return
means the call has closed or the complete log could not be retained.
`progress` accepts status, percent and structured custom events. Only the
execution layer can advertise a move to the background.

A regular foreground call streams `tool.progress` without creating a task or
a log. A tool that supports background execution uses `ctx.runTask`. Choose
`output.kind: "records"` for a program with structured session output or
`"existing"` when the task already has a conversation or journal. The adapter
joins the original work with `wait()`. The runtime invokes `run` once.

Keep the latest `tool.detachable` event on the tool card. Both identifiers
are required when requesting a transfer. A previous execution's button
cannot move a resumed call. Wait for admission before updating the card.

```ts
const manager = session.background
if (manager) {
  const reply = await manager.requestDetach(offer.toolCallId, offer.executionId)
  if (reply.moved) {
    const output = await manager.outputSource(reply.taskId)
    const preview = await output.snapshot(16 * 1024)
    showTask(reply.taskId, preview.content)
    const subscription = output.follow?.(preview.nextCursor, page => {
      if (page.replace) showTask(reply.taskId, page.content)
      else appendToTask(reply.taskId, page.content)
    })
    // When closing the panel, call await subscription?.stop()
  }
}
```

Every viewer keeps its own opaque string cursor. Use `source.read()` for
the first page or `source.read(snapshot.nextCursor, maxBytes)` to continue
after a preview. Pass `nextCursor` back unchanged. Use windows of at least
4 bytes so one UTF-8 character always fits. Drain `hasMore` before waiting
for the next update. An agent snapshot shows the tail of its latest answer.
Reading from the start pages through that answer. A new answer sets
`replace` on its first page. Questions and MCP results support snapshots only.
`manager.readOutput` and `manager.readOutputDelta` use the same sources.

A `capacity` or `input` response leaves the call attached. Retry after a
slot opens or the user responds. An `output` response means the runtime
could not confirm the entire prefix. A storage failure after transfer sets
`outputIncomplete` independently of the execution outcome.

Commands write their own files. Reopening a file requires a unique match for
its original environment. Supply a stable `fileSystemId` for an existing SSH
connection or a Cloudflare route. Programs write to a `code-run:` address
in the session store. A restored program can be read without the sandbox.
Server deployments can stream foreground output without local persistence.
Work that outlives a server request needs a durable remote executor.

## Model settings

Set `modelSettings` on an agent, in `config.defaults` or in the session config. Use the
resolved model's pi API id as the key for native settings. Both call modes apply the matching
entry over common settings, including after a model switch.

```ts
import type { ModelSettings } from "operon-agents";

const modelSettings = {
  reasoning: "high",
  providerOptions: {
    "openai-responses": { serviceTier: "priority", reasoningSummary: "detailed" },
    "anthropic-messages": { thinkingDisplay: "omitted" },
  },
} satisfies ModelSettings;

const session = await local.sessions.create({ config: { modelSettings } });
```

A session replaces the whole default `modelSettings` object. Configure credentials and
connections on the model manager. Keep transport, headers and retries out of saved settings.

## MCP tools, tasks and events

Set `config.mcp.servers` on a session or `config.defaults.mcp.servers` on the Harness.
The default protocol setting is `"auto"`. Pin `"legacy"` for a server that cannot handle a
discovery probe, or `"2026-07-28"` to require the newer protocol. Check
`session.mcp?.list()` for the negotiated versions and advertised extensions.
Discovery, including pagination, TTLs and tool list changes, belongs to each connection.
Approvals, tool metadata, background tasks and event consumers belong to each session.

```ts
const session = await sessions.create({
  config: { mcp: { servers: { ci: { transport: "http", url: ciUrl } } } },
  bindings: {
    mcpRuntime: {
      approveSubscription: ({ server, name, arguments: args }) =>
        server === "ci" && name === "build" && args.project === projectId,
    },
  },
});
const mcp = session.mcp!;
const events = await mcp.events.list("ci");
const watchId = await mcp.events.watch("ci", "build", { project: projectId });
// Later, when the agent should stop receiving build notifications
await session.background!.stop(watchId);
```

Supply live bindings again on restore or return them from `resolveBindings`.
`approveSubscription` enables the model tools `ListMcpEvents` and `SubscribeMcpEvent`
on event-capable connections. The callback runs for each new watch and again on restore.
A watch validates the arguments and payload, groups nearby events and delivers them
as untrusted extension input. The session records its cursor after journaling the batch.
Replay depends on the peer's cursor support. The last 512 event IDs per watch suppress
repeats. A batch over 16,000 characters produces a truncated preview.

For a host-only consumer, use `await mcp.events.subscribe(server, name, args, options)`,
iterate it with `for await`, and call `await stream.cancel()` in a `finally` block.
This path leaves authorization, handling and cursor storage to the host. Poll and push
use the SDK. Webhook reception needs an HTTP endpoint provided by the host. Configure
`webhook` on the transport and mount `transport.clientView!.events!.webhookHandler!()`
at that URL. Session close releases owned subscriptions. The grouped APIs also include
`tools.list`, `prompts.list/get` and `resources.list/templates/read/subscribe`.

A tool can finish immediately, request input or return a remote task. A foreground form
uses the live responder or suspends the call with its request state. Configure
`mcpRuntime.elicit` to handle forms in the host. Pending background forms are available
through `mcp.tasks.pendingInput(localTaskId)` and `mcp.tasks.respond(localTaskId, answers)`.
Answers are keyed by input request ID, with a value such as
`{ action: "accept", content: { approved: true } }`.

The main agent follows remote tasks through the existing background manager.
Use `session.background` to inspect status, read the result and stop a task.
The agent receives a completion notice. Closing a session releases local tracking.
On reopen the session uses the saved remote handle after checking the user ID,
session and server identity. Set `principal` on a credential when the upstream
account can change independently of the user ID. Keep it stable across token refreshes.
`autoBackgroundMs` on the server or runtime opts ordinary long calls into background
execution. Such a call can only resume after a restart if it obtained a remote task ID.
The framework never retries the original tool invocation to recover a missing result.

By default, unfinished MCP tasks keep the session loaded. Hosts that can wake
the session independently can set `bindings.mcpRuntime.keepSessionAliveForTasks`
to `false`. A remote job can then release the session between status checks once
its handle has been saved. An open session keeps polling. Local subscriptions,
calls with no remote handle, outstanding input and uncommitted results keep the
session loaded. A resumed session queries the saved handle on the same MCP server.

## User hooks

[Configure hooks](HOOKS.md) for lifecycle events, tool review and live updates from trusted Claude Code settings files.

## Tracing

Every session drives the `TracingProcessor` the `infrastructure` hook returns as `tracing`: one
trace per run (a prompt and everything it triggers), spans for agents, turns, model generations,
tool calls and sub-agents, the session id on every span as `gen_ai.conversation.id`. By default
spans are metadata only. Pass `content: "delta"` to also record the system prompt, the messages
the model was asked to answer, its output, tool arguments and results — enough to replay a
conversation in a trace viewer. Local Jaeger:

```sh
docker run --rm -p 16686:16686 -p 4318:4318 jaegertracing/jaeger:2.9.0
```

```ts
import { NodeTracerProvider, BatchSpanProcessor } from "@opentelemetry/sdk-trace-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { OTelTracingProcessor } from "operon-agents/tracing";

const provider = new NodeTracerProvider({
  resource: resourceFromAttributes({ "service.name": "my-agent" }),
  spanProcessors: [new BatchSpanProcessor(new OTLPTraceExporter({ url: "http://localhost:4318/v1/traces" }))],
});
const tracing = new OTelTracingProcessor({ tracer: provider.getTracer("my-agent"), tracerProvider: provider, content: "delta", shutdownProvider: true });

const harness = await createLocalHarness({
  config: { defaults: { model } },
  infrastructure: () => ({ tracing }),
});
```

`content: "full"` repeats the entire context on every generation (trace size grows with steps ×
context); `contentMaxChars` caps each attribute; `redact: true` masks tokens, emails and keys
before export when the collector is not on the same machine.

A run that pauses for an answer (`turn.paused`) ends its trace at the pause — the turn with
reason `paused`, the suspended tool calls marked, not failed — and the run that continues it is
the next trace of the same session. Spans are exported when they end, so a wait that may last
days is never an open span. `examples/linear-github/server/langfuse.ts` shows the same
processor exporting to Langfuse.

