# operon-agents

[![npm](https://img.shields.io/npm/v/operon-agents?logo=npm&color=cb3837)](https://www.npmjs.com/package/operon-agents)
[![CI](https://github.com/nickqiaoo/operon-agents/actions/workflows/ci.yml/badge.svg)](https://github.com/nickqiaoo/operon-agents/actions/workflows/ci.yml)
[![node](https://img.shields.io/badge/node-%E2%89%A5%2022-5FA04E?logo=node.js&logoColor=white)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/operon-agents?color=blue)](./LICENSE)

A host-agnostic execution kernel for building agents, wrapped in rings that can be swapped
independently: engine-level modules, a process-level runtime, user-space extensions, and deployment
hosts. Every choice about *where code runs, where state is stored, and which model is called* is
pushed out to an adapter, so the same agent loop serves a local interactive session and a managed
multi-tenant server without a single `if (mode === "server")` in between.

> **Status: alpha.** The API is not stable and breaking changes are expected.
> npm's `latest` tag points at the current alpha, so a plain `npm install operon-agents` resolves
> to one. Pin an exact version if that matters to you.

## What it does differently

**Interruptions survive the process.** When a tool call needs approval and no approver is present,
the run is persisted rather than held in memory. Kill the process, reopen the session tomorrow,
answer by `approvalId`, and execution continues from the recorded batch. The same applies to a tool
that calls `ctx.suspend()`. If one call in a batch awaits approval the whole batch is held, so the
paused frame is never half-executed.

**One permission chokepoint.** `PermissionManager` is a session-level singleton and `buildAuthorizer`
is the only authorization entry, with four modes: `manual`, `workspace`, `yolo`, and `auto` (an
LLM-driven approver). Auditing has exactly one landing point.

**A bad extension cannot take down a run.** Extensions are user-space programs: they may be absent,
they are time-limited (30s at decision points, 1s for observers), and a throw is logged and stepped
over. Capabilities — permissions, compaction — are the opposite: always present, unbounded, and a
failure fails the run. The dividing question is whether skipping the logic once costs you a feature
or causes an incident.

**Where tools run is a seam, not a setting.** `Environment` expresses intent (timeout, output cap,
streaming) and each backend honors it natively — local process, OS-level sandbox (macOS Seatbelt /
Linux bubblewrap), or a vendor sandbox (E2B, Cloudflare). `RunCommandResult.exitCode` may be
`undefined`, so callers must face "the backend could not confirm" instead of reading a fabricated
zero.

**Four storage backends, one contract.** memory, disk (JSONL), Postgres and Redis implement the same
`SessionStore`. History is folded one way through a shared function, so the live path and the replay
path cannot drift apart.

## Install

Requires Node 22+.

```bash
npm install operon-agents
```

The other packages are optional and installed only if you need them: `operon-sandbox` (E2B or
Cloudflare sandboxes), `operon-os-sandbox` (OS-level sandboxing of local commands),
`operon-managed-agents` (server and client), `operon-agents-peers` (agent-to-agent messaging),
`operon-code-mode` (the model writes a program that calls its tools).
`operon-agents-core` comes in as a dependency — depend on it directly only when you are assembling
a host yourself.

The Grep and Glob tools shell out to [ripgrep](https://github.com/BurntSushi/ripgrep); install it
(`brew install ripgrep`, `apt install ripgrep`) if you want those tools to work.

To work on the framework itself, clone and build (pnpm 10+):

```bash
git clone https://github.com/nickqiaoo/operon-agents.git
cd operon-agents
pnpm install
pnpm build
```

## Quickstart

```ts
import { createLocalHarness, type AgentEvent } from "operon-agents";

const harness = await createLocalHarness({
  homeDir: ".agent-home",   // sessions persist here — resumable
  config: {
    workDir: "workspace",   // the agent's scope on disk
    defaults: {             // what every session starts from; a session overrides it field by field
      model: "anthropic/claude-opus-4-8",
      permission: { mode: "workspace" },  // auto-approve tools that stay inside workDir
    },
  },
});

const session = await harness.sessions.create();

session.onEvent((ev: AgentEvent) => {
  if (ev.type === "assistant.delta") process.stdout.write(ev.delta);
});

const result = await session.prompt("create greeting.txt with a haiku, then read it back");
console.log(`\n${result.status} · ${result.usage.output} output tokens`);
await harness.close();
```

`createLocalHarness` provides disk-backed sessions, the local environment and a shared cron
scheduler. Use `harness.sessions.create()` for each conversation and `harness.close()` on shutdown.

For a multi-user service, construct one `createServerHarness` per worker. Bind the authenticated
identity for each request with `harness.sessions.asUser(userId)`. The same session API works on
both deployments. The server starts fileless and accepts a sandbox or MCP credentials per session.
See [deployment and lifecycle](packages/agents/README.md#deployment-and-session-lifecycle).

Set `ANTHROPIC_API_KEY` (or the key for whichever provider you configure) before running. Supported
provider types: `anthropic`, `openai`, `openai_responses`, `google-genai`, `vertexai`, `kimi`.

An endpoint the engine does not ship with — a local server, a gateway, a proxy — is declared in
`<homeDir>/providers.toml` as an address plus how to authenticate. `createLocalHarness` reads the
file and asks each endpoint which models it serves, so those models are then nameable exactly like
built-in ones.

From code, add a provider to `harness.modelManager`. `register()` takes plain configuration and can
accept model ids it has never seen, which suits settings a user typed in. `models.setProvider()`
takes a provider built with `createProvider`, for when you want to state each model's facts yourself.

```ts
harness.modelManager.register({
  id: "corp",
  api: "openai-completions",
  baseUrl: "https://llm.corp.internal/v1",
  apiKey: process.env.CORP_API_KEY,
  allowUnlisted: true,
});

harness.modelManager.models.setProvider(createProvider({
  id: "lab",
  auth: { apiKey: envApiKeyAuth("Lab API key", ["LAB_API_KEY"]) },
  models: [endpointModel({
    id: "my-model",
    provider: "lab",
    api: "openai-completions",
    baseUrl: "https://llm.lab.internal/v1",
    contextWindow: 256_000,
  })],
  api: dialectStreams("openai-completions"),
}));
```

Either way the model is then named as `provider/model`, for example `session.setModel("lab/my-model")`.

### Model settings

Use `modelSettings` for generation settings on an agent, in `config.defaults`, or on a session.
Put common fields at the top level. Key native options by the **pi API id** the model uses.
The `corp` gateway above uses the `"openai-completions"` entry. Switching models selects the
matching entry on the next request.

```ts
import type { ModelSettings } from "operon-agents";

const modelSettings = {
  reasoning: "high",
  maxTokens: 4096,
  providerOptions: {
    "openai-completions": { reasoningEffort: "medium" },
    "openai-responses": { serviceTier: "priority", reasoningSummary: "detailed" },
    "openai-codex-responses": { textVerbosity: "low" },
    "anthropic-messages": { thinkingDisplay: "omitted" },
  },
} satisfies ModelSettings;

const session = await harness.sessions.create({ config: { modelSettings } });
```

The same fields work in `config.toml` under `[modelSettings]` and
`[modelSettings.providerOptions.openai-responses]`. A session's `modelSettings` replaces the
whole default object. `session.setThinking()` overrides the common reasoning level. The adapter
translates common settings, then explicit native fields win. On budget-based Claude models the
common `maxTokens` reserves space for the answer and pi adds the thinking budget. A native
`maxTokens` sets the total ceiling. Model and context limits still apply. On OpenAI-compatible
APIs, pi applies raw `samplingParams` last, so keep them distinct from named settings.

Configure credentials on the manager and pass `connection` to `register()` or `resolve()` for
headers, timeouts, retries, transport, identity, environment and custom fetch. These stay outside
saved settings. The config parser validates common fields, API ids and host-only fields.
TypeScript checks API-specific fields against pi's types. Each model determines which options
it supports. For per-attempt HTTP hooks see [extensions](packages/agents/docs/extensions.md#provider-http).

### Session overrides

Most harness defaults can be replaced for one session. Pass the session settings to
`sessions.create({ config })` or replace the saved configuration on a cold open with
`sessions.resume(id, { replaceConfig })`.
That covers `model`, `modelSettings`, `agent`, `tools`, `disabledTools`, `appendSystemPrompt`, `permission`, the
subagent settings and the turn limits. A model named in the session, or by a Workflow's
`agent(prompt, { model })`, reaches subagents in this order: `agent(prompt, { model })`, the model a
subagent declares, the session's model, then the harness's. `modelSettings`, `tools`,
`appendSystemPrompt` and `maxStepsPerTurn` only shape the default agent, so passing one beside a
complete `agent` is an error.

`tools` picks from the registered palette; `disabledTools` takes tools away by name, wherever they
come from — a built-in (`Bash`), a capability's (`Skill`, `Monitor`), an MCP server's
(`mcp__github__create_issue`), `Agent` or `Workflow`. A disabled tool is left out of every request,
of what SearchTool finds and of what a Code Mode program can call, so a call to it fails as an
unknown tool whatever the permission mode. Subagents inherit the list. It is a collection like the
others: a session's replaces the harness's whole, and `[]` brings everything back.

```ts
// A session that talks and delegates, but never runs a shell or spawns subagents itself.
await harness.sessions.create({ config: { disabledTools: ["Bash", "Agent", "Workflow"] } });
```

A host's own actions go in as `bindings.extraTools`: tools the session's default agent gets on top
of the ones its profile picks, run in process. They are the root agent's own — offered directly,
never deferred behind SearchTool or put in a Code Mode catalog, and not handed to subagents. Like
any binding they are live objects, so a restore must hand them in again; a name the profile already
uses is an error.

```ts
const startTask = defineTool({ name: "start_task", description: "…", parameters, execute: (args) => app.startTask(args) });
await harness.sessions.create({ bindings: { extraTools: [startTask] }, config: { disabledTools: ["Bash"] } });
```

### What a session runs on

Two things decide a session, and they are kept apart:

- **Its setup, as data** — `config` (`SessionConfig`): model, the names of registered tools and
  agents, MCP servers, permission, extension parameters, limits. A field given replaces the
  harness's default; a field left out inherits it; `false` turns a capability off. It is stored
  with the session.
- **The live objects it runs on** — `bindings`: a sandbox (`environment`), a credential provider,
  application `context`, an `Agent` or model built in code. They cannot be stored, so they are
  provided again on every open.

```ts
const session = await harness.sessions.create({
  config: { model: "anthropic/claude-opus-4-8", mcp: { servers: { github: { url: "https://mcp.example/github" } } } },
  bindings: { environment: sandbox, context: { userId } },
});
await session.close();
// Later, or in another process: nothing is repeated but what cannot be written down.
const again = await harness.sessions.resume(session.id, { bindings: { environment: sandbox, context: { userId } } });
```

The harness's own configuration is a `HarnessConfig`: the defaults every session starts from, a
`policy` no session can override (allowed permission modes, pinned rules, MCP transports,
isolation), and the process-level settings. It is the same object whether you write it in code or
read it from `config.toml` (`loadHarnessConfig()`), and a host that keeps configuration in a
database builds the same thing — the harness reads no file on its own.

Use `resolveBindings` to acquire live dependencies when the harness opens a session, including
sessions opened by extensions. The server preset requires a user ID and checks it before calling
the resolver.

```ts
const harness = await createServerHarness({
  config,
  resolveBindings: async ({ session, config }) => {
    const sandbox = await acquireSandbox(session.userId, session.id);
    return {
      environment: sandbox.environment,
      mcpCredentials: createCredentialProvider(session.userId),
      context: { userId: session.userId, model: config.model },
      release: () => sandbox.release(),
    };
  },
});
harness.sessions.onOpened((session) => {
  const off = session.onEvent(forward);
  session.setApprovalHandler(askTheUser);
  return off;                                   // runs when this instance closes
});
```

The harness calls `resolveBindings` once per create, cold restore or fork. Concurrent callers
joining an open share its bindings. A loaded session keeps its current bindings. The resolver
receives `session`, a read-only snapshot of the effective `config`, `operation`, `origin`, an
optional `source` and a shutdown `signal`. Return `SessionBindings` directly or return nothing.
Returned keys override the same keys in per-call `bindings`. When the session closes or assembly
fails, each distinct release callback runs once in reverse acquisition order.

Set shared defaults in `config.defaults`. Use `config` on create and fork. The harness owns
a deeply frozen copy of the defaults and policy. The resolver, capability factory and session
see the same immutable effective configuration. Use the session setters for live changes.

```ts
const sessions = harness.sessions.asUser(verifiedUserId); // use harness.sessions locally
const current = await sessions.resume(id);             // {} also attaches
await current.close();
const restored = await sessions.resume(id, {
  replaceConfig: { limits: { maxTurns: 6 } },
  bindings: { context },
});
```

`sessions.resume(id)` joins an open in progress, returns an existing instance or restores a
saved session. Missing history raises `SessionRepositoryNotFoundError`. Supplying bindings or
`replaceConfig` requires an unloaded instance. A concurrent load raises
`SessionAlreadyLoadingError` and an existing instance raises `SessionAlreadyLoadedError`.

**Migration** — Replace `resume(id, { config })` with `resume(id, { replaceConfig: config })`
only when supplying a complete replacement. Omit the field to keep the saved setup. The
runtime model, thinking level and permission mode survive unless explicitly changed. Defaults
apply afresh on each open. Use `sessions.get(id)` for an in-memory lookup and
`sessions.loaded` for a snapshot of fully open instances. The Harness shortcuts and
direct Map operations on the manager have been removed.

`sessions.onOpened` runs before the first run and can return a cleanup function. A listener
failure or cancellation before commit discards staged settings. A close during commit waits for
the commit and closes the resulting instance. Built-in stores commit the changed settings
atomically. Implement `SessionStore.putSessionSettings` for crash atomicity in custom stores.

`harness.sessions.messages(id, { limit?, before?, address? })` reads a session's transcript
**without opening it**: a closed session stays closed — no instance, no capabilities, no recovery,
no open listener — so a sidebar can show a parked conversation without waking it. It returns what
happened, including messages a compaction has since summarized away (each message once, the
compaction as a marker), as pages newest first: pass the returned `next` as `before` for the page
above. An open session is read through its own store, so the reply of the run that just finished is
on the page; text still streaming is not — follow that live with `observeProjection`.

A restore never quietly substitutes a default for something the session was created on. A session
opened on a sandbox and reopened without one throws `SessionDependencyMissingError` instead of
running on the harness's own filesystem; the same holds for a fork, and for a session an extension
creates from a sandboxed one. A configuration outside the harness's policy throws
`SessionPolicyViolationError`.

Extensions use the same operations: `actions.createSession` / `forkSession` / `resumeSession`
(session half) and `host.createSession` / `resumeSession` (harness half) all go through the
assembly above, so what they open is resolved and wired like any other session.

`permission` defaults to `{ mode: "workspace" }`. Choose `yolo` explicitly, and only behind a sandbox.

A session takes messages three ways. `prompt` sends one and resolves with that run's result.
`followUp` sends one without waiting for the result. `steer` interrupts the turn in flight, joining
it at the next step boundary. On an idle session all three start a run, and while a run is going,
prompts and follow-ups each get a run of their own, in the order they arrived. All three refuse a
closed session and one waiting for an answer, with `SessionClosedError` and
`SessionInterruptedError`. `cancel` also drops what the user queued.

## User hooks

[Configure user hooks](packages/agents/HOOKS.md) to import trusted Claude Code settings, review tool calls,
add context and run checks at session or turn boundaries. Use `watchSettings` for live file updates
or `session.updateHooks()` to replace the current session’s hooks.

## Examples

Each example is runnable and imports from `operon-agents` exactly as a real consumer would.

| Example | What it shows |
| --- | --- |
| [`local-quickstart`](./examples/local-quickstart) | The smallest thing that works: one session, streamed events, a printed result. |
| [`steer-and-interrupt`](./examples/steer-and-interrupt) | Steer a running turn, cancel it, and answer a human-in-the-loop approval. |
| [`durable-interruption`](./examples/durable-interruption) | Persist an approval, close the harness, reopen the session, resume by `approvalId`. |
| [`goals-and-transcript`](./examples/goals-and-transcript) | A goal-driven session with a turn budget, then reading the conversation log back. |
| [`managed-agents`](./examples/managed-agents) | A managed control plane: HTTP + SSE, steer/interrupt, a swappable E2B sandbox, plus a client. |
| [`assistant`](./examples/assistant) | Delegate to background agents, update running tasks and approve requests while chatting on port 5271. |
| [`project`](./examples/project) | Coordinate independent threads, approve simulated publishing and receive automatic reports on port 5262. |
| [`app-server`](./examples/app-server) | Drive the harness from another process over NDJSON JSON-RPC on stdio — both ends written out. |
| [`extension-template`](./examples/extension-template) | The canonical file extension, esbuild-bundled to one file a harness loads at runtime. |
| [`peers-extension`](./examples/peers-extension) | An extension with a `create` half — process-shared state across sessions. |

```bash
cd examples/local-quickstart
ANTHROPIC_API_KEY=sk-ant-... pnpm start
```

## Entry points

`operon-agents` exports what an application needs and nothing else. Built-in tools are on
`operon-agents/tools`, and `/llm`, `/mcp`, `/protocol`, `/tracing` and `/telemetry` hold their own
primitives. Hosts composing a custom deployment (capabilities, stores, extension plumbing) use
`operon-agents/advanced`. `operon-agents/internal` has no stability guarantee.

## Packages

| Package | Role |
| --- | --- |
| `operon-agents` | The public SDK entrypoint. Start here. |
| `operon-agents-core` | The kernel: turn/step/tool-call loop, interruption and resume, permissions, event and store contracts. |
| `operon-managed-agents` | Managed server and TypeScript client — a stateless API surface plus workers that claim sessions from a Postgres work table. |
| `operon-agents-peers` | Peer discovery and messaging between agents, built entirely on the engine's public seams. |
| `operon-code-mode` | Code Mode: the model writes a TypeScript program that calls its tools, run in a confined QuickJS (WebAssembly) runtime; every call goes through the engine's tool pipeline. |
| `operon-sandbox` | Host-side sandbox lifecycle (E2B, Cloudflare), handing the framework a vendor-driven `Environment`. |
| `operon-os-sandbox` | OS-level command sandboxing for the local environment, degrading to a plain local environment where unsupported. |

`operon-pi-tui` is private and not published. `packages/agents-tui`, the terminal client built on it, is
no longer maintained and is excluded from the workspace build.

## Architecture

Six rings, with dependencies pointing inward only — the kernel never imports an outer ring and does
not know its names:

```
⑥ adapters      Environment impls · store backends · model vendors
⑤ hosts         local: app-server · TUI    server: managed-agents
④ extensions    tools · injection · commands · shared resources
③ harness       session fleet · service registry · loader · barrier
② capabilities  compaction · permissions · background · skills · mcp
① kernel        Runner · Session · AgentRun · AgentTurn · AgentStep · runCalls
```

The kernel defines three ports and knows only the interfaces: `Environment` (where commands run),
`SessionStore` (what is remembered), and `ChatModel` (which model answers).

[`docs/architecture.md`](./docs/architecture.md) is the full map — the execution path, the composition
rules, a walkthrough of one prompt through all six rings, and a table of which layer a given
requirement belongs to.

## Development

```bash
pnpm build        # build every package
pnpm build:clean  # wipe dist and .tsbuildinfo first — use this before publishing
pnpm typecheck    # build, then typecheck all packages in parallel
pnpm test         # per-package test suites
TEST_JOBS=4 pnpm test   # several files of a package at once
pnpm evals        # evaluation harness (compaction fidelity, auto-approver accuracy)
```

The Grep and Glob tools shell out to ripgrep, so `pnpm test` needs `rg` on PATH.

### Releasing

```bash
pnpm version:set 0.1.0-alpha.1   # moves all six publishable packages at once
```

Internal dependencies are `workspace:*` and resolve to real versions at pack time, so only the
`version` fields move. Commit the bump, push it, then run the **Publish** workflow from the Actions
tab and pick a dist-tag. Publishing authenticates through npm trusted publishing (OIDC) — there is
no token stored in the repository — and refuses to run unless a clean build, the typecheck and the
full test suite pass first.

What changed in each release is recorded in [CHANGELOG.md](./CHANGELOG.md).

## License

MIT — see [LICENSE](./LICENSE). Portions were adapted from kimi-code, also MIT; its copyright and
permission notice are reproduced there.
