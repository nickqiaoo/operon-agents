# Examples

Runnable examples for the framework, from the smallest possible local script up to a
Managed-Agents-style HTTP control plane. Every example imports from the published
**`operon-agents`** package (`import { … } from "operon-agents/advanced"`) — exactly what a real
consumer writes. In this monorepo the package is a `workspace:*` dependency, so build it
once and the examples resolve it:

```bash
pnpm install          # links the workspace
pnpm build            # builds operon-agents (+ the sandbox adapter)
```

Assistant, Project and MCP Gateway start with a local demo model and embedded PostgreSQL.
For examples that call a real model, export an API key.

```bash
export ANTHROPIC_API_KEY=sk-ant-...
```

Override the model with `MODEL="provider/model"` (default `anthropic/claude-opus-4-8`).

| Example | What it shows | Shape |
| ------- | ------------- | ----- |
| [`local-quickstart`](./local-quickstart) | The smallest thing that works: one local session, stream events, print the result. | local script |
| [`steer-and-interrupt`](./steer-and-interrupt) | Live event rendering + **steer** a running turn + **cancel** + a human-in-the-loop **approval** handler. | local script |
| [`durable-interruption`](./durable-interruption) | Persist a manual-approval interruption, close the Harness, reopen the disk session, and **resume by `approvalId`**. | local script |
| [`goals-and-transcript`](./goals-and-transcript) | A **goal-driven** session with a turn budget, then reading the flat **conversation log** (`getRecords`) back. | local script |
| [`managed-agents`](./managed-agents) | The **Anthropic Managed Agents product** shape on this framework: control plane, SSE events, steer/interrupt, swappable **E2B sandbox** — plus a client that drives it. | HTTP server + client |
| [`chat-sdk`](./chat-sdk) | A **chat bot** on the managed server: Vercel's Chat SDK (web adapter; Slack/Teams/Telegram are one adapter away) bridged to `operon-managed-agents` -- streamed replies, tool-call traces, transcript replay from the session log. A port of Anthropic's Chat SDK quickstart. | HTTP server + web page |
| [`linear-github`](./linear-github) | An **engineer on Linear and GitHub**: delegate a Linear issue, it clones the repo, asks in the thread (durable questions → Linear elicitations), opens a PR, and keeps working from `@mention`s in PR review comments -- one managed session per issue. Chat SDK's Linear + GitHub adapters bridged to `operon-managed-agents`. | HTTP server + webhook bot |
| [`assistant`](./assistant) | Delegate to background agents, update running tasks and approve requests while chatting on port 5271. | HTTP service + web page |
| [`project`](./project) | Coordinate independent threads, approve simulated publishing and receive automatic reports on port 5262. | HTTP service + web page |
| [`mcp-gateway`](./mcp-gateway) | Connect two simulated mailboxes through an MCP gateway, keep OAuth tokens in an encrypted vault and approve outgoing mail on port 5281. | HTTP service + web page |
| [`app-server`](./app-server) | Drive the harness from **another process** over the NDJSON JSON-RPC **stdio protocol** — spawn a server, handshake, stream events, answer approvals. Both ends written out. | stdio server + client |
| [`extension-template`](./extension-template) | The canonical **file extension** (session-only): one `ExtensionDefinition`, esbuild-bundled to a single file a harness loads from `extensionDir`. Start here for a plugin. | loadable plugin |
| [`peers-extension`](./peers-extension) | The same, for an extension **with a `create` half** (process-shared state): `export default peers({…})` bundled and loaded — the shared-state counterpart to `extension-template`. | loadable plugin |

## The two seams every example turns on

1. **Deployment (local ⇄ server)** — there is no "mode" inside the engine. `createLocalHarness`
   (`packages/agents/src/local.ts`) bundles the local conventions; a server calls `createHarness`
   directly and injects its own backends (Pg/Redis store, sandbox environment, stdout log, no cron).
   See `managed-agents` for the worker assembly and `assistant` and `project` for complete services.
2. **Environment** — where tools actually run. Local by default; flip to an E2B / Cloudflare
   sandbox by opening an `operon-sandbox` workspace and passing its environment as
   `environment` (see `managed-agents`). Sandbox lifecycle stays with the host;
   the agent, sessions, and events stay identical.

## Running

```bash
cd examples/<name>
pnpm start        # local scripts run to completion; servers listen on a port
```
