# operon-agents Architecture: The Onion, Kernel and Hosts, Capabilities and Extensions

> This is the **top-level map** of the framework. After reading it you should be able to answer: how
> many layers is the code in, what does each own, why was it cut this way, and which layer does my
> requirement belong to?
> Beyond this map, the source is the reference: the header comments on the files named throughout
> carry the detail that would otherwise live in a companion note.

---

## 0 · In one sentence

**A host-agnostic execution kernel wrapped in four rings: session-scoped framework modules
(capabilities), a process-level runtime (the harness), user-space behavior (extensions), and
deployment hosts (local / managed) — with every choice about *where it runs, where it is stored, and
which model it calls* pushed out to adapters in the outermost ring.** Dependencies point inward only,
and inner rings know nothing of outer ones. That is the onion.

---

## 1 · The onion: six rings and the direction of dependency

```
                    ┌──────────────────────────────────────────────────────────────┐
                    │  ⑥ Adapters / substrate  sandbox(E2B·Cloudflare) os-sandbox   │
                    │     Environment impls · Store backends(disk/pg/redis/memory)      │
                    │     · model vendors                                           │
                    │  ┌─────────────────────────────────────────────────────────┐ │
                    │  │  ⑤ Hosts / products    local: app-server · TUI · desktop │ │
                    │  │                        server: managed-agents           │ │
                    │  │  ┌───────────────────────────────────────────────────┐  │ │
                    │  │  │  ④ Behavior  extension (value channel/file channel)│  │ │
                    │  │  │     cron · peers · shared browser · telemetry …   │  │ │
                    │  │  │  ┌─────────────────────────────────────────────┐  │  │ │
                    │  │  │  │  ③ Process runtime  Harness(packages/agents)│  │  │ │
                    │  │  │  │     session fleet · ServiceRegistry ·        │  │  │ │
                    │  │  │  │     extension runtime · loader/barrier ·     │  │  │ │
                    │  │  │  │     composition root (local)                 │  │  │ │
                    │  │  │  │  ┌───────────────────────────────────────┐  │  │  │ │
                    │  │  │  │  │  ② kernel extension point: capability │  │  │  │ │
                    │  │  │  │  │     compaction · permission policy ·  │  │  │  │ │
                    │  │  │  │  │     background · skills · plan · mcp… │  │  │  │ │
                    │  │  │  │  │  ┌─────────────────────────────────┐  │  │  │  │ │
                    │  │  │  │  │  │  ① Kernel   agents-core          │  │  │  │  │ │
                    │  │  │  │  │  │   Runner·Session·AgentRun        │  │  │  │  │ │
                    │  │  │  │  │  │   AgentTurn·AgentStep·runCalls   │  │  │  │  │ │
                    │  │  │  │  │  │   protocol · LoopHooks · 3 seams │  │  │  │  │ │
                    │  │  │  │  │  │   (ChatModel/SessionStore/Environment)│  │  │  │  │ │
                    │  │  │  │  │  │                                   │  │  │  │  │ │
                    │  │  │  │  │  └─────────────────────────────────┘  │  │  │  │ │
                    │  │  │  │  └───────────────────────────────────────┘  │  │  │ │
                    │  │  │  └─────────────────────────────────────────────┘  │  │ │
                    │  │  └───────────────────────────────────────────────────┘  │ │
                    │  └─────────────────────────────────────────────────────────┘ │
                    └──────────────────────────────────────────────────────────────┘
                       Dependency direction: outer → inner. Inner rings never import outer
                       rings and do not know their names.
```

| Ring | Package / directory | Responsibility in one line | Explicitly **not** responsible for |
|---|---|---|---|
| ① Kernel | `agents-core` (`agent/`, `loop/`, `conversation/`, `protocol/`, `tool/`, `store/` contracts, `permission/`, `events/`) | The **semantics** of the agent loop: the turn/step/tool-call cycle, interruption and resume, the single point of permission enforcement, the contracts for events and persistence | Knows nothing of "another session", of what cron or todo are; does not load files; does not choose backends |
| ② Capability | `agents-core/src/capabilities/`, `mcp/`, `plugins/` | Framework modules that **change run semantics**, participating in the loop via `LoopHooks`/tools/injectors/gates/policies | Fixed at session open |
| ③ Harness | `packages/agents` (`harness.ts`, `session-manager.ts`, `extensions/`, `local.ts`, `server.ts`) | The process-level runtime: session fleet, service registry, extension runtime and loader, deployment presets | Contains no new engine behavior (pure composition of core primitives) |
| ④ Extension | `packages/agents/src/cron/`, `agents-peers`, `examples/*-extension` | Behavior **on top of** the engine: tools, injection, commands, events, shared resources; attachable, time-limited, absent-tolerant | Carries no vetoing or safety logic |
| ⑤ Host | `packages/agents/src/app-server/`, `managed-agents` | Exposes the harness to a person or a network: stdio JSON-RPC / SSE+HTTP / terminal | Does not change the engine; only injects backends |
| ⑥ Adapter | `sandbox`, `os-sandbox`, `store/{disk,pg,redis}.ts`, `llm/` providers | Implements the three ports the kernel defines (Environment / SessionStore / ChatModel) | Contains no business logic |

**Why an onion rather than a flat set of packages**: this framework serves two deployments at once
(local interactive, server managed). What genuinely diverges between them is storage, process model,
extensibility, permission interaction, and execution substrate — and **none of those five is the agent
loop itself**; they are the five rows of the table above. Push what varies outward, lock what does not
inward, and 80% of the logic is written once while the 20% of specialization grows in the outer rings, with no
`if (mode === "server")` anywhere in between (the code comments call this **Invariant 7: there is no
mode in the engine**).

---

## 2 · ① The kernel: the execution path and three seams

### 2.1 Execution frames and logical turns

```
Runner.run(agent, input)           one run: open/close Session, run lock, ownership resolution, guardrail, teardown
 └─ AgentRun(agent, ctx, state)    turn loop: handoff, injection, assembling tools/hooks, interruption decisions
     └─ AgentTurn(run, model)      step loop: maxSteps, steer drain, HITL resume
         └─ AgentStep(turn)        one model call: streaming retry, event decomposition, guardrail, append assistant message
             └─ runCalls()         one batch of tool calls: parse → authorize → schedule → execute → settle
```

`AgentRun` schedules turns, follow-ups and handoffs. `deriveChild` creates a separate execution
frame for each subagent. Each frame owns an `ExecutionBudget`. Its `executionUsage` snapshot
tracks turns, steps, model attempts (including retries), actual tool invocations, active time
and token usage. A resumed tool can run again within the same model step. The session counts
its root model usage once per response. An active goal counts the same usage as it is charged and
stops the turn at the step that reaches its token or time budget. It counts turns when they
complete, before the scheduler chooses a follow-up or asks continuation hooks.

Auto-approval responses count towards the same budget, including classifier retries and
escalation to a second stage. `executionUsage.reviewCalls` and `reviewUsage` are subtotals.
The journal identifies these charges with `source: "review"` and carries the stage, model
and available request and response IDs. Only the agent's own request measures context usage.

`TurnProgress` in `conversation/turn.ts` owns the step number, recovery count and accumulated turn usage.
An approval suspends the turn. A live responder keeps it in memory. A durable pause stores
serializable progress under `InterruptionFrame.execution.progress`. Both paths finish the pending
tool batch before advancing the step number. A checkpoint written before this field existed
resumes at step one. A second question from the same tool gets a new `approvalId`.

`AgentTurn` resolves the instructions, permissions and hooks for the active frame. `AgentStep`
reads the tools again after compaction, projects the catalog and applies request hooks. Each
holds a reference to the object above it and reads what it needs from there. Only tool calls get
a narrower input, `ToolCallInput`, because a tool that calls another swaps its signal and event
sink. The context report uses the final request. A host can supply extensions by
value and bind a `NullEnvironment` for a fileless session. It skips project instructions, skill
discovery and default filesystem tools. Strict isolation disables automatic project instruction
and skill discovery even with a sandbox. The host can still supply tools and explicit skill roots.

Full compaction retains complete, text-only user prompts, and tasks delegated by a parent agent,
from the removed prefix after the summary. The opening request and recent instructions have priority. The allowance is capped
at 20,000 estimated tokens, 10% of the effective window, half the savings and the remaining
room below the compaction threshold. The checkpoint stores these messages and their origins
once in `kept`. Live clients use `history.compacted.retained` indices into the old prefix.

Compaction keeps what it knows per agent and per model: how often it failed, and how large the
window really is. The window is the smallest of the model's own, `maxContextTokens` when the host
sets it, and the size the provider last rejected. The summary request repeats the system prompt,
tools and settings of the agent's last request, so the provider reads the history from its cache.
Only a request that is too large, or a summary that ran out of room, is asked for again with less:
first with more recent messages left verbatim, then without the oldest ones, which the model is told
about. An earlier summary always stays in front and is updated rather than rewritten.

A response that stops at the output limit is not an answer. The turn asks the model to go on, up to
three times in a row, and `RunResult.output` joins the pieces. Tool calls in such a response are not
run; each gets a result that says so. When the answer still does not end, the run ends with `error`
and the partial output.

A deferred MCP tool keeps its loaded description until the definition leaves history.
Changes in parameters, output schema, version or side-effect hints retire the old executor.
A server changing behavior without changing the schemas or hints should publish a new version.

### 2.2 Three seams: the kernel knows only interfaces

| Seam | Interface | Implementations in the kernel | Implementations outside |
|---|---|---|---|
| Execution substrate | `Environment` (`tool/environment.ts`) | `LocalEnvironment`, `NullEnvironment`, SSH | `operon-sandbox` (direct E2B/Cloudflare vendor SDKs), `operon-os-sandbox` (Seatbelt/bubblewrap wrapping LocalEnvironment) |
| Persistence | `SessionStore` + `SessionRepository` (`store/`) | memory, disk (JSONL) | pg, redis — **four backends, one contract** |
| Model | `ChatModel` / `ModelManager` (`llm/`) | provider registry | each vendor |

The design stance of `Environment` deserves its own note: `RunCommandOptions` expresses **intent**
(timeoutMs, maxOutputBytes, onOutput) which each backend honors with its own native means, rather than
handing POSIX process mechanics to the caller to assemble — an assembly that works only on the local
backend and fails silently on a sandbox. `RunCommandResult.exitCode` may be `undefined` and
`terminated` may be `false`, so the type forces callers to face the case where the backend cannot
confirm, instead of fabricating a zero.

`SessionStore` has the shape **① a linear append log + ② KV current state + ③ optional
watch/flush/rewrite**. The log is flat, sharded by address, append-only; history is obtained by
folding it one way through `reduceHistory`, and live and replay paths share the same fold function
(`HistoryFold`), so **the two paths cannot drift apart semantically**.

### 2.3 Invariants the kernel establishes

These belong to the kernel rather than a host, because skipping any one of them once is an incident:

- **Single owner**: runs on the same session are serialized (`withRunLock`; Invariant 2 in the code
  comments), and across processes this is guaranteed by the work table's lease plus a fencing token
  (`SessionWork`, see §6.2). A bare `Runner` takes no lease: its host must own the session id.
- **A single point of permission enforcement**: `PermissionManager` is a session-level singleton and
  `buildAuthorizer` is the sole authorization entry. The current frame's transcript and tool table
  that `auto` mode needs are bound per turn through a closure and never hung on the manager shared by
  concurrent frames; approval auditing has exactly one landing point. Four modes:
  `manual | workspace | yolo | auto`.
  All configured rules validate their patterns and optional environment names when loaded.
  A rule without an environment applies only to the root. Host `policy.permission.rules`
  can deny an action or require fresh approval in every mode, even after a session grant.
  A resumed approval is checked against the current host policy. The built-in classifiers
  use direct prompts, follow-ups and structured question answers for user intent. Summaries
  can carry restrictions. Messages from tools, peers and extensions cannot grant consent.
- **Durable interruption**: "absence of an answerer makes it durable" — with a live approver present
  the loop asks one by one, otherwise `pauseRun` persists to disk; a tool's `ctx.suspend()` is always
  durable. If even one tool in a batch awaits approval, **the whole batch does not run** (repark),
  which keeps the paused frame intact. That is what makes "start → hit an approval → kill the process
  → reopen tomorrow → answer by approvalId → continue where it stopped" hold
  (`examples/durable-interruption`).
- **Everything the model can see goes through `ConversationContext`**, with `messages` read-only; the
  journal is written serially in a chain, each write caught individually, and errors accumulate to be
  thrown once at `flush()`.
- **Events and records are separate**: low-frequency structural events (`agent.*`, `turn.*`, messages,
  pauses) carry a stable `eventId` and are replayable (in `committed` mode they are persisted before
  publication; `immediate` mode preserves local latency), while high-frequency deltas go only to live.
  `SessionProjection` establishes the snapshot/live boundary atomically on a single thread, so a late
  consumer (a UI opening, an SSE reconnect) finds each event either in the snapshot or in the live
  stream — **never dropped, never duplicated**.

### 2.4 Tool execution and output ownership

After authorization, `runAndFinalize` creates one `ToolExecution` per attempt.
It owns the call signal and `ctx.output`. Nested dispatch inherits this signal.
A resumed call has a fresh execution id, so an old UI action cannot move it.
Ordinary calls stream directly to the live event channel. The default Server
profile allocates no local log and offers no local transfer. Managed commands
and delegates retain their remote submission and restoration protocols.

| Output source | Foreground | After transfer |
| --- | --- | --- |
| Ordinary tool | Live progress and a final return value | No transfer |
| RunCode | Bounded in-memory prefix, then structured records in a session shard | Same writer and one terminal record |
| Bash with an attached driver | Tail the command's redirected file | Keep the same file and stop the live tap |
| Agent, Workflow and MCP | Conversation, journal or MCP progress | Read the existing canonical source |

`requestDetach` matches a specific offer, reserves a slot and flushes through
the last accepted byte at request time. New chunks stay ordered behind that
prefix. Completion, cancellation and pending approval can still win. A
successful registration transfers the original controller and releases the
foreground wait. Only then does the loop receive the task id. An explicit
background request reserves capacity and prepares the output before running
the tool. Registry admission is local. Durable status persistence runs
asynchronously and a later restart uses the existing reconciliation rules.

RunCode stores `code_output` events under a fresh `code-run:<uuid>` address.
This output stream is separate from approval replay. The spill threshold
and batch size default to 64 KiB. A 250 ms timer flushes smaller batches
after spill. Pending payloads have a 1 MiB per-call limit and a shared
8 MiB default per manager (`maxBufferedOutputBytes`). Preparation times
out after 15 seconds. An individual store operation times out after 30
seconds. An uncertain append ends the stream and marks it incomplete.
No confirmed prefix is resent. Foreground completion waits at most 250 ms
for the final flush. A confirmed stream publishes its `outputAddress`.
An unconfirmed stream reports `outputIncomplete` so readers know the
retained output may be partial. The tool result keeps its own status.

A completion notice goes to the inbox of the frame that started the task. That frame waits before
it finishes: up to `commandWaitMs` (10 minutes) for a command or MCP call, until the task ends for
an agent, workflow or question, and not at all for a monitor. If the frame has ended, the
nearest running ancestor receives the notice, which names who started the task.

Workflow resume follows the structure of the script (`replay-scope.ts`), not the order agents
finished in. Every `parallel()` thunk and `pipeline()` item is a line of its own. A call that ran
live makes the rest of its line run live, since later steps may depend on files it changed, but
not its siblings.

Workflow completion notices include up to 8,000 characters. Larger results
stay in the workflow journal, where `BackgroundOutput` can read them in
pages. A journal write failure sets `outputIncomplete` on the task.

`BackgroundManager.outputSource` binds a task to its original file, session
records or current result. Snapshot cursors and delta cursors use the same
opaque string protocol. File readers track UTF-8 byte offsets. Record
readers track the last consumed sequence plus a byte position within the
next record. Agent readers page through the latest answer by sequence and
byte offset. A newer answer replaces the preview. Only active viewers
schedule follow reads. Background command processes write their own logs
without a pipe to the host. A restored file needs a unique match for the
original environment. RunCode records survive removal of that environment.

---

## 3 · ② Framework capabilities

### 3.1 The contract

```ts
interface Capability {
  name;  tools?;  toolProviders?;  toolFilters?;        // add/remove tools
  hooks?: Partial<LoopHooks>;                            // participate in the step environment (12 slots)
  injectors?;  policies?;  gates?;                       // injection, permission rules, arbitration
  service?; services?;                                  // named handles
  openSession?(ctx: SessionContext); closeSession?();   // per session
  contributions?: readonly RunContributions[];          // ordered groups of run hooks and tools
  accountUsage?(usage: Usage);                          // each root model call or review, as billed
  accountTurn?(usage: Usage, completed: boolean);       // each root turn that ended
  start?(ctx: RunContext, signal); stop?(signal);        // per run
}
```

Framework developers supply a fixed list of capabilities when opening a session.
`Session.open` restores state and calls `openSession` in order, then publishes services.
Closing the session unwinds the list in reverse. A failed open rolls back the components
that already opened. Use `session.service("goal")` or the named accessor to read a service.

Application authors register an `ExtensionDefinition` through the harness. The single
`ExtensionCapability` manages the active runtimes. Each extension retains its own id,
state, records, exposed handle and handler deadlines. `attachExtension` and `detachExtension`
serialize changes with runs so the current run keeps its original registrations.

The twelve `LoopHooks` slots include `beforeRun / beforeInput / beforeStep / afterStep / beforeModelRequest /
afterModelResponse / prepareToolExecution / reviewToolCall / authorizeToolExecution / finalizeToolResult /
shouldContinueAfterStop / recoverStepError`. This is **the kernel's only extension surface** —
permissions, compaction and guardrails all attach through those twelve slots, and there is no second
mechanism.

User-configured [hooks](../packages/agents/HOOKS.md) use these slots. Input hooks see user submissions and child starts. Tool review runs after plan resolution and before authorization. Rewrites re-enter preparation. Hosts opt into HTTP and model handlers separately.

The default bundle installs one user hook engine per session even when it starts empty.
Each event reads one snapshot. The SDK can replace the session layer with `updateHooks()`.
The local preset optionally watches trusted settings once per harness. Each session evaluates
`ConfigChange` against its active hooks and updates only the accepted file's layer. No capability
is detached or reassembled. Closing the session cancels pending reviews and unsubscribes it.
Closing the harness stops the file watchers.

### 3.2 Assembly (`capabilities/assembler.ts`)

Each run assembles the session's capabilities in order. Duplicate names and startup failures
reject assembly. A failed startup calls `stop` in reverse order, including the component that
partially started. The default start and stop deadlines are 10 and 5 seconds. A timeout aborts
the callback's signal. Cleanup errors become diagnostics so later cleanup can still run.

`compose-hooks.ts` applies each slot's semantics. For instance, `beforeStep` stops at the first
block, `authorizeToolExecution` takes the first decision, and `finalizeToolResult` chains
transformations. The handlers of an extension are composed by the same functions. Each user extension
handles its own setup and handler errors.

> **Why define composition per slot instead of a generic middleware chain**: each slot poses a
> different question — "should this be blocked" is a short-circuit problem, "how is the result
> rewritten" is a chaining problem, "should there be another round" is an OR problem. A uniform
> `next()` chain hides those differences in each implementor's hands and makes the composed result
> depend on registration order. Fixing the semantics per slot puts the behavior under the framework's
> guarantee, independent of order.

### 3.3 Gates: the only "reverse question" between capabilities

Every extension point has the engine asking a capability. The sole exception is compaction — it
decides for itself that the context has grown too large, so anyone wanting a say must be asked by
**it**. `CapabilityGates` is a **named table** (currently holding only `compaction`), not a string
bus: that interface is the complete list of "things another capability may veto", and adding an entry
means changing core. The comment says it outright: if it ever grows longer than a hand, that is the
signal to design a real middleware mechanism.

### 3.4 The kernel knows no capability by name

compaction, background, goal, plan, task, todo, skills, workflow, user-hooks, mcp and plugins are all
assembled per session. `defaultCapabilities(ctx)` (`default-capabilities.ts`) is the local host's default list; a
server does not install the local-only ones. The kernel and the assembler know only interfaces:
nothing in `loop/`, `conversation/` or `capabilities/assembler.ts` depends on one of them. What a
tool call runs on (`protocol`, `store`, `llm`, `tool`, `conversation`, `permission`) never imports,
even as a type, from what is built on it (`loop`, `agent`, `capabilities`, `mcp`, `plugins`,
`config`); `e2e-layering.ts` checks.

`Session`'s accessors are the one place core does name them, and that is a deliberate trade:
`session.goal` over `session.requireService("goal")` at ~58 call sites, paid for by this class
listing eleven names. A host's own capability needs nothing here — `session.service(name)` reaches
it. Which tier an accessor gets is decided by one question: **when the capability is not open, is
that a failure or an answer?**

- **REQUIRE** (`T`, throws `ServiceUnavailableError` naming the capability that provides it) —
  `goal`, `plan`, `todo`, `task`, `skills`, `plugins`, `compaction`, `workflow`. Asking a session
  with no goal capability for its goal is a misconfiguration; returning `undefined` would turn it
  into a silent no-op. Feature-test with `session.service("x")`, never `session.goal?.…` —
  optional chaining guards a null result, not a throwing getter.
- **PROBE** (`T | undefined`) — `mcp`, `background`, `spawner`, `compactionView`. A session with no
  MCP has no servers to report; one with no background capability has no past runs. "None" is
  something the caller can act on, and it stays visible at the call site.

---

## 4 · ③ Harness: the process-level runtime, and why this layer exists

Core's world holds only "one session, one run". The following have no representation in core at all,
which is why an outer ring is required:

| Only the harness has this | Where it shows up |
|---|---|
| **Another session** | `ExtensionHost.newSession / fork / openSession / listSessions`; the peers spawn factory |
| **A process-level shared instance** | `HarnessInfrastructure`, what the `infrastructure` hook returns (§5.7); extension services sit beside it by id in `ServiceRegistry` (`extensions/services.ts`) — indirect handles, lease counting, one generation serving only its own |
| **Local workspace resources** | The local harness owns the MCP pool and file caches. Session capabilities borrow individual endpoints (§5.7). |
| **Extension runtime** | `ExtensionCapability` in `extensions/index.ts` manages an ordered set of `ExtensionRuntime` instances. Each translates user registrations to loop hooks and isolates handler failures. |
| **File loading** | `extensions/loader.ts`: file → import → value → attach; manual approval accounted by mtime |
| **Model provider registry** | `HarnessOptions.modelManager`: one per harness, edited in place through `harness.modelManager` — `register()` for plain configuration, `models.setProvider()` for a provider built with pi's `createProvider` |
| **Deployment presets** | `createLocalHarness` wires local storage, workspace caches and cron. `createServerHarness` requires an owner and sets up fileless execution, strict isolation and committed publication. |

The comment on `createHarness()` pins down its nature: **"pure composition of core primitives — no new
engine behavior"**. The harness is not a second engine; it is a composition root.

> The presets pass data and hooks to the same engine. `infrastructure` constructs shared
> dependencies. The harness checks ownership, computes the effective configuration and validates
> policy before calling `resolveBindings` on create, cold restore or fork. The resolver sees a
> read-only configuration snapshot and supplies live dependencies. `sessionCapabilities` assembles
> the session's capabilities. The [managed example](../examples/managed-agents/server.ts)
> uses the server preset with an explicit environment registry.

---

## 5 · ④ Extension: behavior on top of the engine

### 5.1 One definition, two halves

```ts
interface ExtensionDefinition<TShared, TParams, TServices> {
  id: string;                                         // durable identity (slug); state/records are scoped by it
  harness?(host): TShared;                             // process half: once per harness, the return value is the service (registered under id)
  uses?: (keyof TServices)[];                         // whose services this consumes: validated at registration, resolved into session
  session(api, { shared, params, services }): cleanup;  // session half: once per session
}
```

There is no second type, no `tier` option and no `getService`: providing is `harness` (once per
process, its return value registered under `id`), consuming is `uses`, registration happens once
(the `createHarness({ extensions })` array or `extensionDir`), and per-session variation is
`sessions.create({ config: { extensions } })`. There is no tier between the process and a session (§5.7).
`session` only ever sees **handles** (`ctx.shared` / `ctx.services`) and never holds an instance —
which is the precondition for hot replacement.

### 5.2 `ExtensionAPI`: two channels, four seams

- **`api.on(name, handler)` — decision points** (15 events: `run.start / step.start / step.end /
  run.settled / model.request / model.response / tool.call / tool.authorize / tool.result /
  compaction.before / provider.headers / provider.payload / provider.response / session.start /
  session.end`). The return value participates in the loop; physically it is a `LoopHooks` slot.
- **`api.onEvent(listener)` — observation.** Read-only, straight through to `EventSink`, fault-isolated
  and torn down with the extension. They are separate because some things exist only on the event
  stream (a sub-agent's `agent.started` fires for every frame, while `run.start` fires only for the
  top level).
- **Four general-purpose seams** (see `extensions/types.ts`): `registerCommand` (commands),
  `emitEvent` (events), `expose` (a control-plane handle) and `records()` (reading provenance back);
  plus `api.state` (durable KV), `registerTool` and `registerInjector`. The host **never writes glue
  for an individual extension** — moving cron out of core used each of the four seams once, and the
  four cron-specific RPCs in app-server were replaced by one generic `runCommand`.

### 5.3 Guardrails: an extension is a user-space program

| | capability | extension |
|---|---|---|
| Presence | necessarily present | may be absent (not loaded or detached is normal) |
| Timeout | unbounded | 30s at decision points, 1s for observers; a timeout means it is skipped |
| Failure | the run fails | isolated: logged, and the run continues |
| Position in the pipeline | anywhere | fixed, occupying one slot |
| Consumed by name by the engine | possible via the `service` slot | no (it reaches the host through `expose`) |
| Attach/detach | fixed at session creation | attach/detach at run boundaries, reload from file |

Read the guardrails the other way around: **the correctness of a run may never depend on any
extension.** The framework promises that a bad extension cannot drag down a run, and the price is that
extensions cannot carry vetoing logic. By OS analogy: a capability is a kernel module, an extension is
a user-space program.

### 5.4 Two delivery channels, the same object

```
                 ┌── value channel: createHarness({ extensions: [def] })
                 │   server side: compiled into the host, shipped with the process, changing code = rolling restart
ExtensionDefinition ─┤
                 └── file channel: extensionDir/<id>/{manifest.json, index.js}
                     client side: a single esbuild bundle, load/reload/unload
```

The only differences between the channels are who hands the definition to the framework and where the
configuration comes from. **The server's stability comes from there being no mechanism at all behind
the registry** (no replace, no loader, no barrier); **the client's liveness comes from that same
registry wired to a loader and a barrier**. The manifest carries only what must be known *before*
importing code (`id`/`entry`/`engine`/presentation fields); `harness` and `uses` are always read from
the definition, avoiding two sources of truth.

### 5.5 Hot replacement: handles plus a barrier, one generation serving only its own

Two layers:

1. **Replacing the implementation** (the interface did not change): `ServiceRegistry.replace()` swaps
   the table entry atomically, drains leases on the old instance, and disposes it — with zero session
   participation.
2. **Replacing the shape** (method signatures or the tool set changed): `harness.replaceExtension()`
   goes through the **boundary rendezvous barrier** — take the mutex → install a run gate on every
   session → wait for all of them to reach a run boundary → detach the old and attach the new while
   everything is at rest → release. On timeout it **abandons the change, releases, and reports the
   stuck sessions**; it never aborts a user's in-flight run.

> **Why not rolling replacement**: to save a single global pause, rolling replacement invents a
> two-generation window, and that window spawns three problems — split brain, generation-aware
> factories, and the terminal state of stragglers. All three are artifacts of coexistence. Once the
> barrier restores the "no coexistence" rule, all three disappear together, and the result is
> **guaranteed by mechanism rather than by the discipline of service authors**. Our sacrifice runs the
> opposite way from a multi-tenant server's (which would bound the wait and force the change through):
> we abandon the change to protect the run. That difference is precisely the difference in guarantee
> tier between "single-user local" and "multi-tenant server".
>
> **Why no topological sort is needed**: the dependency graph is a depth-1 bipartite graph
> (session-level consumers → process-level services, one direction), and only one service is replaced
> at a time. The flat model retains the option of upgrading to graph algorithms (roughly 250
> incremental lines), whereas an engine model cannot be taken apart in reverse — the asymmetry favors
> the flat model.

### 5.7 Lifetimes: who builds it, how many exist, how long it lives

A harness owns the repository, model runtime, logger and the harness half of each extension.
Each loaded session owns its live bindings and the capabilities it opens. `harness.sessions`
manages these runtimes and the durable catalog. `sessions.for(ownerKey)` is a lightweight view
over the same manager. It carries the authenticated identity and requires no teardown.

**Local sharing.** The local preset pools each shareable MCP endpoint by canonical work
directory, name and configuration. Replacing one endpoint leaves other connections intact.
The last borrower starts an idle timer, five minutes by default. Explicit session credentials
and private endpoints stay out of the pool. Bounded instruction and skill caches validate file
revisions when a new session reads them. A session with its own environment reads through it.

**Unloading.** `session.tryUnload()` checks runs, queued work, background tasks and holds
before starting teardown. The local preset can opt into a sweep with `sessionIdleTimeoutMs`.
The sweep leaves instances with per-open caller bindings loaded. Local callers restore a
durable record with `sessions.resume(id)`. A resolver supplies any required live objects
again. Managed workers open the runtime under a lease and close it before releasing the slot.

**Session ownership.** `session-manager.ts` keeps one registry per harness. The trusted host,
owner views and leased workers share its reservations and live handles. A plain resume joins
an authorized open in progress. A leased worker always needs its own instance. A close before
commit cancels the open. Once commit starts, it waits for the published instance and closes it.
`harness-session.ts` owns the run gate, accepted runs and teardown of a single handle.

| File in `packages/agents/src` | Decides |
|---|---|
| `session-setup.ts` | What an open request means: stored setup, defaults, policy, bindings |
| `session-assembler.ts` | The open transaction, and undoing it when a step fails |
| `default-capabilities.ts`, `session-mcp.ts` | The standard bundle, and which MCP connections a session owns, borrows or views |
| `session-agents.ts` | Which agent a session runs, with its own overrides |
| `value-extensions.ts`, `extension-sessions.ts` | Services of by-value extensions, and the sessions extensions open |
| `reshape-barrier.ts` | Holding every session at a run boundary while a shared service is replaced |

**Opening and persistence.** `session-assembler.ts` reads the persisted runtime overrides once,
validates the immutable configuration, resolves bindings and stages settings. The harness wires
capabilities and listeners before committing. Core Session consumes the preloaded settings and
log. Attaching to a live session skips assembly. Managed workers open through
`leaseHost(harness)` (`operon-agents/internal`) and
supply the agent registry's complete setup on each open. Built-in repositories return ownership
and title with the handle. Legacy adapters fall back to a separate lookup. In-memory, disk, Postgres and
Redis stores commit changed settings together. Custom stores without `putSessionSettings` use
compensating writes if a write fails. Open listeners remain responsible for their external effects.

**Cold execution.** Assembly reads each shard from its checkpoint and shares those records with
the projection and core. Under the same exclusive ownership, the first ordinary run reuses the
live lifecycle frames. If the main shard has no handoff, the root agent owns the conversation.
Transfers still require edge and acceptance checks. A standalone Runner acquires execution
ownership before recovering from storage, even when its caller supplied preloaded history.

**Durable pauses.** The core Session owns the current `interrupt` state while it holds execution
rights. A new session starts with no pause. Reopening reads the state once alongside the log.
Local turns reuse it until the session closes. A Managed worker opens a fresh session for each
lease, and the gateway can enqueue input without loading this state. A standalone Runner checks
storage after acquiring execution rights because ownership can change between runs.
Hosts should use `respond` and `cancelInterruption` for a live session. Direct edits to its
`interrupt` key bypass the run lock and become visible only on reopen.

Every queued prompt checks for a pause under the run lock. A resume also checks the interruption
ID and revision. The session updates its view after a successful write or delete. If the outcome
is uncertain it rereads the state. If that read also fails, automatic wake-ups stay blocked until
the next successful check.

**Disk catalog.** A versioned snapshot plus an append-only index supports cold listing without
reading the individual session states. Before changing identity, deletion, interruption or usage,
the store records a pending update. It clears the marker after indexing the committed state.
A local lock per session ID serializes state changes across processes and project directories.
Create and fork recheck the ID under this lock, including soft-deleted entries. Recovery
skips markers owned by active writers and rereads only the affected directories after a crash.
Open repositories check the catalog file identity and length, fold appended bytes into their
cached map and reload a replaced snapshot. A missing, outdated or malformed catalog triggers
a full rebuild. I/O and parsing failures leave the authoritative state intact.
On open, a healthy catalog with at least 256 operations and at least four operations
per retained session is folded into one snapshot. Soft-deleted entries remain in the
snapshot. Appends and snapshot replacement share a local writer lock. Compaction reads
only the catalog and any pending updates. It runs without a background timer.

On the first append to each shard, the store checks the final JSONL record under
the append lock. It adds a missing newline to a complete record or truncates an
incomplete write at the last line boundary before computing checkpoint offsets.

**Cron.** One local harness owns the timer and the durable job registry. Session tools expose
only jobs targeting their own session. A persistent job reserves a delivery ID before enqueue.
The cursor advances when the session journal records consumption or discard. After a crash,
the scheduler requeues an outstanding journal entry with its original ID. A busy target can
retry on a later tick while other sessions proceed. Forking leaves jobs with the source. Deletion cancels them.

Session teardown calls each component's `closeSession` in reverse order under a deadline.
`harness.close()` stops admission on all live handles before waiting for any one of them.
In-flight opens finish or roll back with their run gates held. Once the sessions have closed,
the harness unregisters extension services newest first and calls `HarnessInfrastructure.close()`.

Run and frame own no lifetime either: `RunState` is a plain object per agent (what
the whole run shares sits in `RunState.run`, built once), and the loop (`loop/`) never resolves
anything — construction happens at open, the hot path reads plain fields. Where state OWNED by a
frame goes is
[State and Lifetime](./state-and-lifetime.md): a lifetime decides when an object is destroyed, an
identity (`address`, `turnId`) decides whose data it is, and the test for which mechanism applies
is whether the thing has a `close()`.

Extension services are the one string-keyed corner (§5.5): an extension is loaded by its id and
names what it consumes in `uses`, so `harness.services` maps those ids onto process-lived
handles. `replace` exists only there, and only because every consumer goes through a handle
(`ctx.shared`, `ctx.services`): a reload swaps the instance behind the handle in place. An engine
object a session was opened with is never replaced — a changed backend (a restarted sandbox, a
reconnected runtime) is new sessions on new parts, not a swap under old ones.

### 5.6 "The seam in core, the behavior in an extension" — the most useful third pattern

When a feature is 99% behavior and the remaining 1% is out of reach, do not promote it to a
capability. Add **the narrowest possible seam** to core and leave the body in an extension.
Peers checks membership and charges send limits before a single delivery attempt.
`replyTo` labels the message. `PeerStore` owns teams, reservations and per-team counters.
`PeerRuntime` owns session creation, delivery and history. Local peers write a mailbox entry,
call `steerTo` and remove the entry on `message.appended`. Queued mail can wake a cancelled
session. Startup replays outstanding mail, so a crash can repeat a local delivery.
Managed uses the owner's session service and its inbox for deduplication and stop handling.
Its PostgreSQL peer store has only teams and members. Spawn errors free the name.
After a crash the member ID identifies the same Managed session and first task.
Internal children receive no team tools. Their usage counts toward the root member's budget. Code Mode (`operon-code-mode`)
is the second case: core gained one entry, `ToolRunContext.dispatch` — a running tool may call other
tools as nested calls through the batch's own pipeline — and the whole feature (the `RunCode` tool,
the QuickJS runtime, the generated declarations, the `only` mode) is an extension over it. The bar
for opening a seam: at least two imaginable consumers, and core remains ignorant of who uses it.

---

## 6 · ⑤ Hosts: two exposures of the same harness

### 6.1 The local host (the main theatre)

- `app-server`: NDJSON JSON-RPC over stdio, the protocol a desktop client uses to drive the harness;
  the generic `runCommand` RPC carries extension commands.
- `agents-tui`: a terminal client, no longer maintained and excluded from the workspace build.
- All local conventions are gathered in `createLocalHarness`: interactive approval (a human is
  present), extension hot reloading, cron.

### 6.2 The server host `managed-agents` (positioned as a product substrate)

Three parts, with hard boundaries between them:

| Part | Responsibility | Key properties |
|---|---|---|
| `SessionService` | The API surface, shaped after Claude Managed Agents: session resources and the events sent to and emitted by them. **It never touches the framework**: creating a session writes a managed record, sending events persists them in the managed inbox, reading history reads the managed event log. It opens no sessions, writes nothing into a runtime journal, and holds no reference to a worker — not even in one process | Stateless and horizontally scalable; the gateway in front is an ordinary reverse proxy needing no owner affinity; **there is no `open()`** — otherwise every read could wake a billable sandbox |
| `SessionWorker` | Claims a session, opens it under its lease and pulls ordered input. A free slot immediately triggers another claim. | A replacement worker replays missing committed output from the runtime journal. The final idle broadcast follows release. |
| `SessionWork` (memory, PostgreSQL or MySQL) | Stores the inbox, managed history, projection position and execution state. Claims advance a fencing token. | A keyed batch, its delivery receipt and its wake commit together. Termination seals the queue under the lease. Status queries read execution state directly. |

Consumption fixes the input's outcome and position in history. A processed input keeps
that position across retries. Once the runtime accepts a prompt, its turn includes model
resolution and context setup. A setup failure therefore ends that turn before another
prompt can reuse the session. The worker publishes the settled result on lease release
or at the turn boundary for a resident session.

The worker claims, and each claim runs one `session-execution.ts` under its lease. Its parts, in
`managed-agents/src/server`:

| File | Decides |
|---|---|
| `session-worker.ts`, `work-repair.ts` | When to claim, and redelivering what a dead holder left undone |
| `session-execution.ts` | Whether a claimed session has anything to run, and what follows once it is drained |
| `session-opener.ts` | Its environment and agent, and what a multi-tenant worker refuses |
| `session-driver.ts` | The loop: read, act, wait, and when this holder may let go |
| `inbox-reader.ts`, `input-handler.ts`, `input-ledger.ts` | Which inputs are next, what each kind does, and which are already dealt with |
| `turn-output.ts` | What clients are told, and how the last turn ended |
| `child-sessions.ts` | How a child's result or question reaches the session waiting for it |
| `reports.ts` | When a thread has settled, how far its report covers and whether to wake its destination |

Input timing and authority are independent. An idle worker holds the turn boundary while
queuing up to 64 messages. A running worker reads only steering and control inputs.
A durable pause allows controls through and leaves ordinary messages in the inbox.
An interrupt returns unread cross-session messages to the inbox. The stop flag is set
atomically on admission and survives release and worker replacement. The next new
instruction or outside event clears it. Child requests can still reach the user.
`AgentSend` delivers delegated instructions to an active child. The child task record saves
its active time budget while waiting for the user. `BackgroundList` can recover task
identities after context compaction.

An independent thread may have one immutable, same-owner `reportTo` destination.
The worker checks child result delivery before checking the inbox. A settled thread
records a history cursor and a pending report under its fence, even when a command
keeps the session resident. Delivery uses a deterministic ID and the destination's
ordinary follow-up path. The repair loop retries unacknowledged reports. A stop or
private chat leaves a silent report pending until the destination receives new input.
The Assistant and Project examples each keep their own business records. They rely on
Managed for these session lifetimes, approvals and recovery. Neither requires Peers.

During takeover, `recovery.ts` reconstructs the unpublished journal suffix through the same
translator and acknowledgement queue. The driver returns the execution result, and the execution
finishes child routing and closes the handle.
`worker-lease.ts` flushes ordered output, then releases the lease with that result or reschedules
the work. A reschedule is a `failure`, which counts and backs off, or a `handoff` from a stopping
worker, which does neither. A lease that lapsed counts as a failure when it is claimed. At
`maxAttempts` in a row the execution fails the pending inputs without opening the session. Only the driver distinguishes a child wait from a human or MCP input request.

Deployment and tenancy are independent. SQL workers default to distributed execution and
check for a shared session catalog and fenced runtime repository before claiming work. PostgreSQL and Redis
compare the current writer token at mutation time. The [Managed Agents guide](../packages/managed-agents/README.md#worker-deployment)
covers single-process deployments and adapter requirements.

Writing and observing are separated at the protocol level: `events.send()` returns the accepted
events with `processed_at: null` (they are durable at that moment); `events.stream()` is live-only
— a client opens it before sending, and on a dropped connection the client fills the gap from
`events.list()` and deduplicates by `id`; `events.list()` pages through the history, inputs and
outputs interleaved, under the same ids. A connection that opts in with `event_deltas[]` also gets
`event_start` / `event_delta` previews of an `agent.message` while it is generated: the worker
broadcasts them on the same ordered channel as persisted events but never records them, and the
buffered `agent.message` reuses the id its preview announced. Each model request is a persisted
`span.model_request_start` / `span.model_request_end` pair; the end follows the message the request
produced, or reports `is_error` when there was none, which is how a client knows a preview it
holds will not be reconciled. `run()` only treats as its ending the idle that follows its
own message coming back processed, so it is never ended early by the turn that was already running.

> **Why single ownership belongs in the framework rather than the application**: it is a
> framework-level invariant, and making every consumer implement
> leases and fencing outsources exactly the part that is easiest to get wrong and hardest to test.

### 6.3 What follows the environment, and what stays with the host

A host passes a sandbox through `bindings.environment` on each open. The server preset
otherwise uses `NullEnvironment`. Each capability chooses how it reaches the outside world.

| | Where it runs | Why |
|---|---|---|
| Built-in tools, `background`, command hooks, the skill scan | **Follow the environment** | All of them reach the world through `Environment` (`environment.run`, `environment.readBytes`), so pointing the environment at a sandbox moves them with it, with no capability aware that anything changed |
| **MCP connections** | **Stay with the host** | `mcp/server.ts` does not mention `Environment` at all. An http server is a network call from the harness process; an stdio server is a **child process of it**. Neither follows the session's environment |
| `todo`, `plan`, `goal`, `task`, `compaction` | Either — it makes no difference | Pure state over the session store; nothing touches the world |

Locally the harness can reuse MCP connections in the same project. On a server a session
typically connects to an HTTP gateway, with credentials supplied per owner on each connection.

**Therefore stdio is a local-host transport.** It is fine, and normal, on a laptop or a
single-tenant self-deployment. On a server host it is four separate problems: the child process
does not follow the environment into the sandbox, so it reads the *host's* disk instead of the
workspace; `HarnessInfrastructure.mcpServers`'s "one set of connections per process" stops holding across
replicas and rolling restarts; a crashing `npx`-launched server takes down a process carrying every
tenant's sessions; and stdio secrets travel in `config.env`, which has no tenant boundary. A server
host therefore states its transports once, in the harness policy:

```ts
createHarness({ ..., config: { policy: { allowedMcpTransports: ["http"] } } })
```

`createMcpServers` refuses anything else **while the set is being built** — not where the transport
is constructed, because that runs inside `attempt()`, whose job is to turn a failure into a
`failed` status and a warning. "This host will not run that" is a startup error the deployer must
not be able to miss, so `McpTransportNotPermittedError` names the offending server before a single
controller exists. A server switched off with `enabled: false` is exempt: it spawns nothing, and
that is how one config file serves both a laptop and a server.

The server preset enforces the HTTP-only policy on every open. On a custom deployment
the host must choose the transports it allows. The default MCP transport is `"stdio"`.

> **The path not taken**: making stdio follow the environment (running the child *inside* the sandbox)
> needs a stdin handle on `Environment`, which was deliberately not built. stdio MCP does not get
> remoted; it is local-host-only, and that is the end of it.

---

## 7 · The journey of one prompt (threading all six rings)

```
⑤ desktop → app-server RPC "prompt"                    (or ⑤ HTTP POST /events → managed inbox → worker pulls it → steerTo)
③ HarnessSession.prompt()  ── run gate (stands down during a barrier) ── extension run.start decision point (30s guardrail)
① Runner.run → acquireSession → withRunLock (single owner)
① Runner.execute → beginRun → ② assembleCapabilities (10s start timeout, absence isolated)
① context = liveContext ?? replayContext (⑥ SessionStore cold replay)
① AgentRun ─ turn loop: drainFollowUps → injectAtTurnBoundary (② injectors) → buildRunTools (② tools ∪ ④ registerTool, ② toolFilters)
①   AgentTurn ─ step loop: drainSteering (④ peers / ④ cron arriving over SteerBus)
①     AgentStep: ② compaction.beforeStep → ⑥ ChatModel streaming → event decomposition → guardrail
①       runCalls: prepare (②/④ rewrite) → ① authorize (the single point of enforcement) → ToolScheduler orders by resource conflict → ⑥ Environment.run
①         approval required and no answerer present → pauseRun persists (⑥ Store) → returns interrupted; otherwise continue
①   settleRun: flush the shard, ② stop (5s timeout)
③ detachRun (quiet point): queued attach/detach take effect here; the barrier rendezvouses here
⑤ events: published per eventPublication (local immediate preserves latency; managed committed persists first) → SessionProjection snapshot/live → SSE / RPC to the frontend
```

---

## 8 · Which layer does it belong to: a decision shortcut

**The litmus test: if this logic is skipped once (timeout, fault, not loaded), is that "a missing
feature" or "an incident"?** Missing feature → extension; incident → capability; neither, just a
backend choice → adapter; needs "another session" or process-level sharing → a seam the harness
provides.

| Requirement | Lands in | Example |
|---|---|---|
| A safety/correctness invariant (permissions, compaction, single owner) | ① kernel / ② capability | permission, compaction, `withRunLock` |
| Changes run semantics, needs the compaction gate / a toolFilter / a session-lived `provides` service | ② capability | background, skills, mcp |
| An object with a lifetime — shared by the process or owned by one session | the matching tier (§5.7): `infrastructure` / `sessionCapabilities`, or an extension's `harness` half | repository, MCP connections, a session's goal store |
| Tools, injection, commands, notifications, telemetry, shared resources, external integrations | ④ extension | cron, peers, browser |
| 99% behavior plus 1% out of reach | open the narrowest seam in core, keep the body in ④ | peers' `steerTo` |
| Where it runs / where it is stored / which model | ⑥ adapter | sandbox, pg, provider |
| How it is exposed to a person or a network | ⑤ host | app-server, managed |

A sense of frequency: extensions are routine (dozens a year is a healthy ecosystem), capabilities are
rare events (single digits a year; more than that means the layering is wrong). Existing capabilities
are not migrated — the criterion is applied only to new ones.

---

## 9 · Design decisions: why, what it bought, what it cost

| Decision | Why | Bought | Cost (recorded openly) |
|---|---|---|---|
| One kernel plus two host profiles, not two frameworks | None of the five things that diverge is the agent loop | 80% of the logic written once; the option of flipping priorities on the same kernel | Host requirements seep into kernel contracts (the store's whole-session sequence semantics is one instance — the cost is isolated, the contract complexity remains) |
| One object per running agent (`AgentRun` over its own `RunState`) | Only a frame that is a value can be made concurrent, derived and serialized | Sub-agents, usage, the interruption tree and workflows share one frame semantics | The five-layer path has a higher cognitive bar than a single-loop design |
| The three seams are interfaces; implementations live in outer rings | The difference between local and sandbox, disk and pg, does not belong in the loop | Four store backends on one contract; a replaceable Environment; `Invariant 7`, no mode | The interface must stay honest to the weakest backend (`exitCode: undefined`; mtime absence falls back to content comparison) |
| A session-level permission singleton with a single enforcement point | When concurrent frames share a manager, the current frame's data must be closure-bound | Auditing has one landing point; the invariant can only tighten inward | — |
| Durable interruption; absence of an answerer makes it durable | Processes die, and approvals and `suspend` must cross them | Kill the process, resume the next day | The store contract, the interruption tree and frame serialization must all land together |
| Capability composition fixed per slot | Short-circuit, chaining and OR are different problems | Behavior is independent of registration order | A new slot means changing core |
| Gates are a named table, not a bus | The table is the complete list of vetoable things | Visible and auditable | Needs redesigning once it outgrows a hand |
| Every extension hook wears a guardrail | A wide surface must be safe, so the contract must be weak | A bad extension cannot drag down a run; live attach/detach | Extensions cannot carry vetoing logic |
| One `ExtensionDefinition` with `harness`/`uses`/`session` | Server and client must not have "two versions" | One body of code delivered to both ends | The session half can only use services through handles |
| Core accepts values only; file loading is a shell | Closures capture host state, so trust travels with construction | No jiti/vm/cache generations; "capability is decided at birth" holds | A third-party ecosystem would need an additional trust layer (deferred until there are submissions) |
| No two generations coexist; rendezvous at a barrier | All three problems of coexistence are artifacts of coexistence | Consistency guaranteed by mechanism, not discipline | Replacing a shape may pause for minutes; on timeout the change fails and is retried |
| A flat service model with no topology | The dependency graph has depth 1 | Upgradable incrementally, not reversible | No support for cross-author service chains (not yet needed) |
| A stateless `SessionService`; workers claim work from the store | A session is not "somewhere", it is in the store | Any replica serves any request; crash recovery is not a special path | Every write must be journaled first |
| Single ownership in the framework | The easiest to get wrong and hardest to test should not be outsourced | Postgres lease plus fencing included in the package | — |

---

## 10 · What this design is good at, and what it costs

**Structural strengths:**

1. The split between kernel and host is real — the package structure delivers it rather than merely
   claiming it, and server capability is a neutral seam rather than an implementation grown around one
   particular cloud.
2. Five converged layers with one `AgentRun` per agent, so a frame is a value and nothing maintains shadow
   state.
3. Durable interruption: approval and `suspend` survive the death of the process, which requires the
   store contract, the interruption tree and frame serialization to be in place simultaneously.
4. A single point of permission enforcement, with an LLM-driven auto-approver as one of four modes.
5. The execution substrate is a first-class citizen: the `Environment` seam plus OS-level sandboxing plus
   vendor sandboxes.
6. The capability/extension split: the kernel knows nothing of todo or cron; a bad extension cannot
   drag down a run; one body of extension code is delivered to both ends; service replacement does not
   depend on author discipline.
7. Trade-offs are on the record — every key decision documents why, what was deliberately left out,
   and what it cost.

**Honest limitations:** verification volume is still thin (predominantly e2e scripts, with CI only
recently wired in); the product surface depends on a closed-source desktop client; ACP is not yet
among the supported protocols; the evaluation loop is early; and the abstraction was paid for in order
to serve multiple hosts, while so far only one host has truly exercised it.

---

## 11 · Reading path and source coordinates

| To understand | Read first | Then the code |
|---|---|---|
| How one prompt runs to completion | §2.1 and §7 of this document | `agent/runner.ts` → `loop/agent-run.ts` → `loop/agent-turn.ts` → `loop/agent-step.ts` → `tool/execution/tool-call.ts` |
| How a capability is composed into the loop | §3 of this document | `capabilities/capability.ts`, `assembler.ts`, `agent/compose-hooks.ts` |
| What the harness has, and why | §4 and §5.7 of this document | `packages/agents/src/harness.ts`, `session-manager.ts`, `session-assembler.ts`, `harness-session.ts` |
| Writing an extension | §5 of this document | `extensions/types.ts`, `examples/extension-template`, `examples/peers-extension` |
| Hot replacement and the barrier | §5.5 of this document | `extensions/services.ts`, `extensions/manager.ts`, `extensions/loader.ts` |
| How a server is assembled | §6.2 of this document | `managed-agents/src/server/{session-service,session-worker,session-execution,session-driver,recovery,worker-lease}.ts`, `examples/managed-agents` |
| Replacing the execution substrate | `examples/README.md` | `tool/environment.ts`, `packages/sandbox`, `packages/os-sandbox` |
| Events and UI state | §2.3 of this document | `events/projection.ts`, `events/publisher.ts` |
