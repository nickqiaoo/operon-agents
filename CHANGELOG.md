# Changelog

All seven publishable packages (`operon-agents`, `operon-agents-core`, `operon-agents-peers`,
`operon-managed-agents`, `operon-sandbox`, `operon-os-sandbox`, `operon-code-mode`) share one
version and are released together, so this file covers all of them.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Managed user and external messages accept `mode: "steer" | "follow_up"`. A busy worker reads
  steer messages between steps and leaves follow-ups in the inbox for the next turn. An idle
  worker queues one page of up to 64 messages together.
- The user-scoped host can `create(request, { reportTo, operationId })`, `delegate`,
  read `latestReport` and drain a session with
  `archive(id, { discardPending: true })`. Thread reports use the same durable inbox as other
  messages. These operations and the delegation origin are reserved for trusted host code.
- `AgentSend` adds instructions to a running child. `BackgroundList` lists active and recent work
  even after compaction. Managed task summaries include titles, results and `waiting_user`.
  Human waits pause the active timeout. A host can call `stopTask` on one background child.
- Peers supports local files and `operon-agents-peers/managed` with PostgreSQL teams and direct
  Managed delivery. Hosts can attach existing sessions to a team without a leader. Actors, message
  IDs and reply targets are visible to the agent.
- The web demo in `examples/assistant` delegates to background agents, forwards mid-task
  instructions and lets users approve requests or stop individual tasks while chatting.
  In `examples/project`, a coordinator opens independent threads and summarizes their automatic
  reports. Users can chat with a thread directly and approve simulated publishing. Both demos
  use a local scripted model and support PostgreSQL or embedded PGlite.
- `examples/mcp-gateway` connects a Managed chat to two simulated mailboxes through
  per-session MCP credentials. A server-side vault encrypts and refreshes OAuth
  tokens. Sending mail requires approval.

- `ToolContextBase.invocationId` names one tool call within a conversation. It stays the same when the
  call continues after a wait. Use it, not the provider's call id, as the key for work a call starts:
  some providers use the same call id again in a later step.
- A message can have the origin `delegation`: a task the parent agent gave this one. The agent carries
  it out and input guardrails check it, but it does not count as the user's consent.
- `HarnessSession.cancel({ discard })` also drops queued messages the user did not write, named by
  the `steerId` of their receipts. Without it they stay queued, as before.

### Changed

- The built-in MCP HTTP transport refreshes provider credentials on HTTP 401, including
  during a tool call or task poll. It calls `invalidate` if available and retries the request
  once in the same MCP session. Concurrent requests share one refresh. A replacement must
  keep the same `principal`. Custom transports handle their own authorization retries.
- **Breaking** Upgrade Managed tables using the SQL in the [Managed README](packages/managed-agents/README.md)
  and roll out workers before enabling API clients that send `mode`. Custom work stores must
  implement filtered reads, stop state, processed-input lookup, archival and report delivery. Custom task
  stores need clock updates, task summaries and pending-result checks.
- **Breaking** Replace the Peers `repo` option with `runtime: localRuntime()` and
  `store: fileStore(existingDirectory)`. Keep the directory for existing team rosters.
  Drain pending mail before upgrading. Startup discards legacy mailbox entries.
  Replace session `member` settings with host `createTeam` and `addMember` calls.
  Add only idle sessions. Change tool arguments from `interrupt` to `mode`.
  The recipient sees `replyTo` as a label. Read `stats(teamId)` per team, including
  model usage from each member's subagents. Failed deliveries count toward send limits.
  Locally, queued messages can start another turn after cancellation. Restarting after
  a crash can deliver a local message twice.
- **Breaking** A Managed interrupt leaves the session stopped across worker changes. Unread
  delegations, peer messages, thread reports and background results wait for new input.
  Child questions and answers still pass through immediately.

- **Breaking** `ToolContextBase` and `SubagentRequest` have a required `invocationId`. Only code that
  builds a tool context or a request by hand has to add it, usually a test.
- **Breaking** `SteerBus.discardUserMessages` is renamed `discardInstructions` and drops queued
  delegated tasks as well.

### Breaking changes to user identity and method names

Update clients, extensions, workers and stores together. There are no aliases or automatic
data migrations. The host supplies a stable, opaque `userId`. The framework only compares
IDs for equality. Use a team ID to isolate by team. Bind each authenticated request with
`service.asUser(userId)`. A scoped caller cannot access a record with a missing user ID.
Unscoped repository access remains a trusted host operation.

| Previous | Replacement |
| --- | --- |
| `harness.sessions.for(id)`, `SessionService.for(id)` | `harness.sessions.asUser(userId)`, `service.asUser(userId)` |
| `ownerKey`, including the HTTP `authorize` result and session metadata | `userId` |
| `sourceOwnerKey`, `requireOwnerKey`, `SessionOwnerFilter`, `perOwner` | `sourceUserId`, `requireUserId`, `SessionUserFilter`, `perUser` |
| `McpCredentialProvider.credentialsFor` | `getCredentials` |
| `SessionContext.inboxFor`, `Session.inboxFor`, `SessionContext.dataFor` | `getInbox`, `getInbox`, `getCapabilityData` |
| `PermissionManager.authorizerFor`, `subagentAccessFor`, `ConfigStore.pathFor` | `createAuthorizer`, `getSubagentAccess`, `getPath` |

Stop workers and back up the data first. Run only the statements for tables present in
each store, using its actual table, constraint and index names. The examples below use
the previous default schema. Keep ID values unchanged.
Lease fields such as `ownerId` and `lease_owner` keep their names.

#### PostgreSQL and PGlite

```sql
-- Core
ALTER TABLE session_meta RENAME COLUMN owner_key TO user_id;
ALTER INDEX session_meta_owner RENAME TO session_meta_user;
UPDATE session_state
SET value = (value - 'ownerKey') || jsonb_build_object('userId', value->'ownerKey')
WHERE value ? 'ownerKey'
  AND (key = 'meta' OR (key LIKE 'bg:task:%' AND value->>'kind' = 'mcp'));

-- Managed
ALTER TABLE managed_sessions RENAME COLUMN owner_key TO user_id;
ALTER INDEX managed_sessions_owner_list RENAME TO managed_sessions_user_list;
ALTER TABLE managed_tasks RENAME COLUMN owner_key TO user_id;
ALTER TABLE managed_tasks RENAME COLUMN owner_slot TO user_slot;
ALTER TABLE managed_tasks RENAME CONSTRAINT managed_tasks_owner_key_owner_slot_key
  TO managed_tasks_user_id_user_slot_key;
```

Renaming a unique constraint also renames its index. Other indexes follow column renames
automatically. PostgreSQL 18 and some PGlite versions can also name `NOT NULL` constraints.
If present, use `ALTER TABLE ... RENAME CONSTRAINT` to update the old column name in those
labels.

#### MySQL 8

```sql
ALTER TABLE managed_sessions
  RENAME COLUMN owner_key TO user_id,
  RENAME INDEX idx_owner_list TO idx_user_list;
ALTER TABLE managed_tasks
  RENAME COLUMN owner_key TO user_id,
  RENAME COLUMN owner_slot TO user_slot,
  RENAME INDEX owner_key TO user_id;
```

#### Redis and disk

- In Redis, rename the hash field `owner_key` to `user_id` in each
  `<prefix>:s:<id>:meta`. Move each index set from `<prefix>:ok:<hash>` to
  `<prefix>:user:<hash>`, retaining the hash and members. Rename the top-level
  `ownerKey` to `userId` in the JSON values for `meta` and MCP `bg:task:<taskId>`
  in each `<prefix>:s:<id>:state` hash.
- On disk, make the same JSON change in the corresponding entries in `state.json`,
  in each `entry` in `session_catalog.jsonl` and in each Managed session metadata
  file `<sessionId>.json`. Leave application data and capability names alone.
  Until migrated, old records are invisible through user-scoped views and saved MCP
  tasks may fail to resume. SQL stores with the old columns will fail queries.

### Fixed

- In managed sessions, a message that arrived just before the session paused for a foreground
  subagent left it stuck until someone pressed stop: the worker kept the session because of the queued
  message, and the subagent was only started once the session was let go. A session that paused for an
  answer from the user kept its worker slot in the same way. The message now stays in the inbox and is
  read when the turn continues.
- On a single-tenant worker, a foreground subagent did not start while a local background command,
  such as a dev server, was still running.
- When the provider used a tool call id twice in one run, the second managed subagent never ran. Its
  call got the first one's task, and a foreground call waited forever.
- The task a managed agent gave its subagent was recorded as the user's own message, so automatic
  approval could take the parent's words for the user's consent. It is now recorded as `delegation`.
  Compaction still keeps its full text.
- `user.interrupt` threw away the result of a background subagent that the main agent had not read
  yet, and nothing sent it again. A background subagent's question, and the user's answer to one, were
  lost in the same way. A stop now drops only messages from the user and from outside. What background
  work sent is kept for the next conversation.
- A message from outside that `user.interrupt` had marked as `discarded` could still start a turn and
  enter the conversation. The stop then failed with `SessionBusyError` and was tried again.
- A background result was lost when a run was cancelled while an input guardrail was checking another
  message that had arrived with it.

## [0.1.0-alpha.50] — 2026-12-24

### Changed

- An http MCP server that drops after it was connected is retried on its own: 5 times, after 1, 2, 4,
  8 and 16 seconds. `reconnectPolicy: false` on `createMcpServers` or `mcpServersCapability` turns it
  off, and a policy given there still applies to stdio servers too. An stdio server is not retried by
  default, and neither is a first connect that fails.
- The retry count starts over once a connection has held for the policy's `maxDelayMs`, not as soon as
  it connects. A server that drops right after every connect used to be retried forever.
- Retries that fail the same way give one warning instead of one each.

### Fixed

- With a model that defers tools, a dropped MCP server had its tools announced as removed, and a call
  was told not to try again. The model now hears that they cannot be called for now, and a call gets
  the reason. Tools that were removed, disabled or filtered out are still announced as removed.
- A server waiting for authorization is no longer retried, and a manual `reconnect()` that overtakes a
  scheduled retry no longer leaves a second retry behind.
- An http MCP server that restarted or expired the session answered every later call with
  `Session not found` and still counted as connected, unless it offers an event stream. The first such
  answer now makes it reconnect at once, and the call that got it runs again on the new connection:
  the server had not run it. This happens once per call, and not when `reconnectPolicy` is `false` or
  the tool now declares other side effects.
- A call that was in flight when an MCP connection dropped is not repeated, since it may have run. Its
  result now says why the connection was lost instead of only `Connection closed`.
- A call later in the same step uses the new connection when the server is already back.
- An http MCP connection that dropped is closed instead of left open until the process exits.

## [0.1.0-alpha.49] — 2026-12-23

### Added

- `SessionConfig.instructionUpdates` chooses what happens when instructions differ from what a
  restored conversation started with: `append` (default), `replace` or `keep`.

- `ToolProvider.whyMissing(name)` (optional) says why a tool listed earlier is away for now. The MCP
  providers implement it.

### Changed

- A conversation keeps the tool definitions it has already sent, stored with the session as the
  prompt snapshot. When an MCP server drops, reconnects or is not up yet on resume, the request stays
  the same and its cache holds; a call to one of its tools gets the reason. New tools go at the end.
  A tool that was removed, disabled or filtered out is dropped at once, and a compaction starts over
  with the tools as they are. Models that defer tools were not affected.
- A new version of the framework's own prompt template reaches an existing conversation at its next
  compaction.
- Reopening a session no longer changes its system prompt when the date, an AGENTS.md file or
  `appendSystemPrompt` changed. That made the provider process the whole conversation again. The
  conversation keeps the prompt it started with, a message tells the model what changed, and the next
  compaction moves the change into the prompt. Set `instructionUpdates: "replace"` for the old
  behaviour. A change to the agent itself still applies at once.
- The request right after a compaction uses the re-read AGENTS.md. It used to reach the prompt only
  on the next turn.
- The descriptions of `Agent` and `Workflow` no longer list the agent types. A message does, and later
  ones say what was added, changed or removed, so a new type no longer invalidates the cache.
  `workflowPrompt()` takes no arguments.

### Fixed

- An AGENTS.md that cannot be read, such as in a sandbox that does not answer, no longer counts as
  deleted. The conversation keeps the copy it has.
- A custom MCP server (`mcpCapability`) that dropped mid-session failed every later run. Its tools are
  now away until it is back.

## [0.1.0-alpha.48] — 2026-12-23

### Added

- `modelSettings.providerOptions` selects typed pi options by API id for agents, sessions and
  `config.toml`. Both streaming and completion calls keep common reasoning and token settings
  when adding native options such as `serviceTier`, `reasoningSummary` and `thinkingDisplay`.
- `createManagedServer(options)` wires the API and a worker over one set of stores. A distributed
  deployment must pass a cross-process broadcaster.
- `harness.ready()` settles once the infrastructure and by-value extension services are up, and
  rejects with what failed.
- `session.withdrawSteer(steerId)` takes back a message sent with `steer` or `followUp` that the
  model has not seen. It returns `false` when it is too late.

- MCP servers can speak protocol version 2026-07-28, through `@modelcontextprotocol/client` 2.6.0. A
  server's `protocol` is `auto` (default: ask, then fall back), `legacy` or `2026-07-28`. With `auto`
  a stdio server is started twice, once to ask and once to use; `legacy` starts it once.

### Security

- **Breaking** Which Bash commands run without asking is now an allow list down to their options.
  It used to list what to refuse, so `env rm -rf x`, `git branch -D main` or `ls 2>file` ran
  unasked. Anything not recognised in full asks: variables, substitutions, redirections, unknown
  options, `git -c`, unlisted environment prefixes. So do `git` and `gh` inside a planted bare
  repository. A local `.git/config` that already names a program to run is still trusted.

### Fixed

- A workflow step whose agent does not finish (a model error, a timeout, a guardrail, a pause for an
  approval) now fails with that reason. Without a `schema` it returned empty or partial text as a
  success, which a resumed run then reused; with one it asked for the answer again and reported
  that `StructuredOutput` was not called.
- A workflow step with a `schema` keeps its agent's `deferTools` setting instead of falling back
  to the default.
- A background task's completion goes to the agent that started it, which waits for it before
  finishing: up to 10 minutes for a command or MCP call, as long as it takes for an agent or
  workflow, not at all for a monitor. If that agent is gone, the notice goes to the nearest one
  still running and says so. It used to go to the root agent only.
- Resuming a subagent counts toward the concurrency limit, can run in the background, and is
  refused while that agent is still running.
- A session whose worker crashes, or whose attempts fail, no longer retries forever. After
  `maxAttempts` (default 10) in a row its pending inputs settle as `failed` and the turn ends with
  a `retries_exhausted` error. The next message starts over. Stopping a worker no longer counts
  as a failure or delays the next one.
- Resuming a workflow no longer depends on which agent finished first. An unchanged `pipeline()`
  is a full hit, and editing one item re-runs that item and what follows the pipeline.
- A tool built with `defineTool` accepts arguments whose intent is clear: `null` for an omitted
  field, a quoted number or boolean, one value for a list, a list or object as JSON text.
- A goal's time budget counts the time agents ran for it, not pauses, idle time or closed sessions.
- A goal's token and time budgets stop a turn at the step that reaches them. They were checked only
  between turns, so one long turn could spend any amount. What a cancelled, failed or handed-off
  turn spent now counts too. `Capability` gains `accountUsage`, `accountTurn` is also told about
  turns that did not complete, and `GoalStore.accountTurn` no longer takes the usage.
- The limit on auto-mode blocks counts per agent. Parallel subagents no longer add up to a prompt,
  or reset the count of one that is stuck.

- A failure during model resolution or turn setup now terminates the consumed message.
  Its caller cannot answer a later prompt's approval request.
- Managed SSE subscriptions close during handshake, shutdown and pending reads.
  The SDK sends large sets of parallel answers in batches of up to 50.
- `session.promptStream()` throws at once when the session is waiting for an answer, as `prompt()`
  already refused to run.
- A managed child session stopped by its deadline tells its parent `Deadline exceeded`, no longer
  `Cancelled`.
- Code Mode tells the model when its program only defined a function and ran nothing, instead of
  reporting that it completed with no output.
- Code Mode's `maxParallel` holds when a finished call and a new one compete for the same place.
- A subagent whose compaction keeps failing no longer turns compaction off for the whole session,
  and switching to a model with a smaller window compacts in time.
- Context overflow is recognised for every provider pi knows, instead of about half of them.
- A compaction that fails for another reason, such as a rejected key, is not sent again with fewer
  messages. A history larger than the window can now be compacted: the oldest messages are left out.
- Clearing old tool results (`micro`) works on a conversation picked up after a pause, and no longer
  clears recent ones after a full compaction.
- Token estimates count Chinese, Japanese and Korean text at about its real size, four times the
  previous estimate, and an image at 1,600 tokens.
- After a stopped run the note about calls without a result goes at the end of the request. The
  system prompt stays as it was, so the provider's cache still applies.

### Changed

- **Breaking** In `operon-agents-core`, the `SessionPort` type is renamed `RunSession` and no longer
  has `store`.
- **Breaking** `runTurn`, `executeStep`, `runToolCallBatch` and their types are no longer exported
  from `operon-agents-core/internal`. A turn and a step now belong to the run they are part of; use
  `Runner`. The unused type `OutputGuardrailMonitorFactory` is gone too.
- **Breaking** `RunnerConfig.lock` is removed, with `SessionLock`, `MemorySessionLock` and
  `AcquireLeaseOptions`. `Runner` never renewed the lease it took, so a run longer than its lifetime
  (30 seconds by default) lost it to the next request. A host that runs one session from several
  processes must hold its own lease around the run, or use `operon-managed-agents`, which does.
- **Breaking** `Agent.outputType`, `RunResult.outputParsed`, `RunResult.outputParseError` and the
  `OutputSchema` type are gone. The schema never reached the model, so nothing made it answer in
  that shape. For structured output on an OpenAI-style API, pass the provider's own format in
  `modelSettings.samplingParams` (`text.format` or `response_format`) and parse `output`; on any
  model, give the agent a tool that takes the answer. A workflow's `agent(prompt, { schema })` is
  unchanged. `Agent`, `RunResult`, `Harness`, `HarnessSession`, `SessionManager` and
  `SessionAccess` lose their output type parameter.
- pi is 1.11.0 (was 1.7.0). Its catalogs gain Claude Opus 5.6 and Sonnet 5.6, GPT-6.3 Astra and
  Gemini Helium. Its OpenRouter chat-completions image API is now `openrouter-chat-images`;
  `openrouter-images` names OpenRouter's `/images` endpoint. `providerOptions` accepts
  `google-interactions`.
- **Breaking** `maxContextTokens` is optional and no longer defaults to 200,000: the model's own
  window decides. A session on a model with a 1M window now compacts near 1M. Set it to keep the
  earlier, cheaper limit.
- **Breaking** An extension's `tool.call` or `tool.authorize` handler that throws or times out blocks
  the call; it used to run. At its deadline a handler's `signal` is aborted. Every `run.settled`
  handler now runs, also after one asked to continue. `CompactionGateContext` and
  `compaction.before` carry the `address` of the agent being compacted.
- **Breaking** A response cut off at the output limit is continued, up to three times in a row, and
  `RunResult.output` joins the pieces. It used to end the run as `completed`. An answer that still
  does not end is reported as `error` with the partial output. `maxTokens` limits one response.
- **Breaking** A native hook that times out, cannot connect or replies with nonsense blocks at a
  blocking event, as a nonzero exit already did. Set `onFailure: "continue"` for the old behaviour.
  Hooks in the nested settings format still continue by default.
- **Breaking** Long command output keeps its beginning and its end. Any tool result over 120,000
  characters is written to a file in full and the model gets both ends and the path.
  `MCP_MAX_OUTPUT_CHARS` is removed.
- **Breaking** `WorkLease.reschedule()` takes `"failure"` or `"handoff"`. Custom work tables report
  `failures` on a lease and count a lapsed lease as one. `retry` means the work was handed back.
- **Breaking** `DeriveOptions.steer` is removed: every child frame has its own inbox. Goals and
  workflow journals stored by earlier versions are not picked up.
- The skill catalog in the context is limited to 16,000 characters. Descriptions shorten first;
  every name stays. An active goal is stated in full once, then one progress line per turn.
- `tool.result` events come as soon as a call finishes, no longer when its whole batch has.
  `ProjectedToolCall.result` holds one until the batch's messages arrive.
- The compaction summary request repeats the system prompt, tools and settings of the conversation,
  so the provider reads the history from its cache. A second compaction updates the first summary.
  `completeWithRetry` takes `responseRetries` to ask again after a response broke off.

- Session and file configuration now validate common `modelSettings` fields and API ids.
  Move native settings into the matching `providerOptions` entry and transport settings to
  the model manager's `connection` before reopening sessions with custom top-level fields.
- **Breaking** Harness session operations now live on `harness.sessions`. Use
  `sessions.get(id)` for one open instance and `sessions.loaded` for a snapshot.
  The deprecated Harness methods and Map interface have been removed.
- **Breaking** Custom Managed stores commit delivery receipts with the batch, implement
  `settleInputs` and `processedInput`, and publish settled results under the lease.
  The separate idempotency cache and `acknowledge` fallback have been removed.
  Remote refreshes are grouped under the optional `work.refreshes` interface.
  Stores that supply `work.tasks` must implement `deferDelivery`, `deferExpiry`
  and `cancelRoot`.
- **Breaking** Replace `resolveSession` with `resolveBindings` and return `SessionBindings` directly.
  `ResolveBindingsRequest.config` is a read-only snapshot of the effective settings. Move configuration
  to harness defaults or pass it on create, fork or cold resume. The server preset enforces the owner
  requirement independently of the resolver.
- **Breaking** Use `sessions.resume(id, { replaceConfig })` for a full replacement on cold
  open. Empty options now attach. The server preset requires an owner in the creation types.
  Use `sessions.for(ownerKey)` for requests and `sessions.loaded` for iteration.
- **Breaking** `defaultCapabilities(ctx, options)` takes the session context first. What the session
  decides (`mcp`, `skills`, `hooks`, credentials, isolation) and what the harness shares are read
  from it, so `session`, `shared`, `mcp`, `skills`, `mcpServers`, `sessionMcpServers` and
  `ownEnvironment` are no longer options. `workspaceMcp.workDir` is gone too: it is the session's.
  To build for something else, pass an adjusted copy of `ctx`. A harness that builds this bundle
  itself now runs the hooks in `config.hooks`. Restrict MCP transports with
  `config.policy.allowedMcpTransports`.
- **Breaking** `SessionCapabilityContext` drops `ownEnvironment`, `mcpCredentials` and
  `strictIsolation`; read `bindings` and `policy`. `isolatedFromProcess(ctx)` says whether the
  session may use what the process shares.
- **Breaking** A tool moves work to the background through `ctx.runTask(options)`. This replaces
  `ctx.detachSignal` and `BackgroundSpawner.runCommandAttached`.
- **Breaking** `BackgroundManager.requestDetach()` also takes the `executionId` from `tool.detachable`, so
  a late request cannot move a later call that reuses the tool call id.
- **Breaking** `Harness.processSharedParts()` is removed; use `harness.ready()`. Leased opens are
  internal to managed workers.
- **Breaking** `localHarnessOptions()` refuses `sessionIdleTimeoutMs`, which only
  `createLocalHarness()` can act on.
- **Breaking** `createSession` and `forkSession` called from an extension's session half accept only
  `title` and `config`, and reject any other key instead of ignoring it.
- **Breaking** `SessionServiceOptions.metadataStore` is required, and `ManagedHarnessOptions` is
  removed in favour of `createManagedServer`. Use `service.for(ownerKey)` for one owner's view.
- `RedisClient` no longer needs `del`, `srem`, `hdel` or `zrem`. Postgres and Redis session stores
  write through one fenced statement or script each.
- Harness defaults, policy and the effective session configuration are deeply read-only.
  Session assembly stages settings through listener completion and skips unchanged writes.
- Permission rules follow the source tool through MCP wire aliases. Session grants are bound
  to the contract. Existing unversioned MCP grants require fresh approval.
- Execution usage counts child model calls, including reviews, once across resumes.
  Tool discovery runs once per request. Disk transcript pages seek by sequence and hydrate
  only records in the requested page.

## [0.1.0-alpha.47] — 2026-12-11

### Added

- `ModelProviderRegistration.costs` prices a provider's models (USD per million tokens, the catalog's shape); usage cost — and so every spend budget built on it — is computed from it, so a custom endpoint can be priced instead of counting as free. `ModelPrice` is exported alongside it and `EndpointModelFields` accepts a `cost`.

### Changed

- The fleet budget is cost-only: `PeerBudget.maxTotalTokens` is gone, leaving `maxTotalCost` and `maxWakes`, and `PEERS_SETTINGS_SCHEMA` no longer offers a token ceiling. A raw token total adds cache reads, fresh input and output — prices an order of magnitude apart — so no token number a person picks means an amount of money.
- `PeerNetwork.observe` takes `PeerObserveOptions` (`{ meter }`), and only a teammate's usage is metered: every ordinary session mounts the Team side, so counting its own conversation as fleet spend paused peer traffic for a network that never sent a message.

## [0.1.0-alpha.46] — 2026-12-10

### Changed

- `FirecrawlProvider` calls Firecrawl's v2 API (`/v2/search`, `/v2/scrape`). Search results now arrive grouped by source, and only web results are read. The default result limit stays 5, which v2 raised to 10.

## [0.1.0-alpha.45] — 2026-12-08

### Added

- `operon-agents/mcp-apps`: `McpAppsHost`, the host side of MCP Apps — App catalog, UI resources, and tool calls from the model or an App on behalf of a session, with request-scoped and server-initiated forms. A server declaring `operon/sessionScoped` serves every session on one connection, each call naming its session in `_meta["operon/sessionId"]`; other App servers get a connection per session.
- `connectMcpClient` (`operon-agents/mcp`): a raw MCP SDK client for hosts that declare their own client capabilities and handle server requests and notifications.

## [0.1.0-alpha.44] — 2026-12-05

### Added

- `defaultCapabilities({ mcpCallMeta })` sends the host's `_meta` with every MCP tool call a session makes, including over connections it shares with other sessions.

## [0.1.0-alpha.43] — 2026-12-04

### Added

- MCP Apps can now receive complete tool results, including metadata needed to display them.

## [0.1.0-alpha.42] — 2026-12-04

### Added

- `LlmAutoApprover` takes `timeoutMs` (default 60s) for a whole verdict, both stages and every retry. Past it the action goes to the approval prompt. `createAutoApprover`'s `timeoutMs` now applies to chat models too.

### Changed

- A foreground `Bash` command still running when its `timeout` passes, explicit or default, moves to the background instead of being killed. It is still killed where there is no background capability and for nested calls, whose program would take the notice for the command's output.
- The result of a call moved to the background through `detach` says the user moved it.
- `LlmAutoApprover` takes stage 1's verdict as soon as it is there instead of waiting for the rest of the answer, asks the deciding stage once more when its answer holds no verdict, and gives stage 2 8192 output tokens (was 4096). The escalation reason now tells an answer that was cut off or empty from one that could not be parsed.

### Fixed

- A judge request that never answered left the call waiting with no end, looking like a running command.

## [0.1.0-alpha.41] — 2026-12-03

### Added

- Expose live tool review start and end events during automatic permission checks.

## [0.1.0-alpha.40] — 2026-12-02

### Changed

- pi is 1.7.0 (was 1.5.0). Its catalogs gain Gemini 4 Neon, Carbon and Hydrogen and GPT-6.2, and drop models their providers retired, among them `qwen4-max-preview` from Qwen Token Plan Individual (use `qwen4-max`). The Qwen Token Plan providers move to their current gateways; the old hosts still work.
- `resolveSession` no longer detects being asked to open the session it is resolving: instead of throwing `HarnessConfigError`, that open waits on itself and never settles. The harness no longer needs `AsyncLocalStorage` for it.

## [0.1.0-alpha.39] — 2026-11-27

### Added

- An additional environment can carry `release`: the session gives its instance back when `updateEnvironments` removes it, when the session closes, or when the open or update that resolved it fails. Hosts no longer track which connections a session opened.
- An additional environment can carry `metadata`, the host's own notes kept with the declaration and never shown to the model.
- `Harness.readEnvironmentDeclaration(id)` reads what a session declares without opening it.
- `WebSearch` takes `domains` and `recency`; providers that cannot filter have the results filtered for them. `WebFetch` pages long content with `offset` and reuses a fetched page for 15 minutes.
- `DeepSeekWebProvider`; `TavilyProvider` also reads pages.

### Changed

- **Breaking:** `FetchURL` is now `WebFetch`, with no alias: rules, disabled-tool lists and stored transcripts that name `FetchURL` no longer match. `fetchUrlTool` is `webFetchTool` and `TavilySearchProvider` is `TavilyProvider`.
- `updateEnvironments` persists the new declaration before installing it, so a store that refuses the write leaves the session unchanged.

## [0.1.0-alpha.38] — 2026-11-26

### Fixed

- Explicit tool targets are validated against the current session environments, including after an environment is removed.
- Workflow steps fail if their requested worktree cannot be created.
- Environment updates reach each active agent frame once, including frames already running when the session environments change.

## [0.1.0-alpha.37] — 2026-11-26

### Changed

- The built-in agent profiles explain where the agent loop runs and identify the default environment for file and shell tools. The same guidance applies to single-environment sessions and subagents.

## [0.1.0-alpha.36] — 2026-11-26

### Added

- A session can bind multiple named environments with `SessionBindings.additionalEnvironments`.
  File and shell tools and the `Agent` tool accept an optional `target` to select where they run.
  Calls without a target use the session's primary environment.
- Environment declarations persist across restores. Hosts reconnect live environments by name and
  can change the declaration between runs with `HarnessSession.updateEnvironments`.
- Permission rules, session approvals and tool hooks can be scoped to an environment. Hosts can
  restrict a subagent to its assigned environment with `home-only` access.

## [0.1.0-alpha.35] — 2026-11-17

### Added

- `SessionConfig.disabledTools` (and `disabledTools` in `config.toml` / harness defaults): tools a
  session never offers, by name, wherever they come from — built-in, a capability's, an MCP
  server's, `Agent`, `Workflow`. They are dropped from the turn's toolset, so they are absent from
  the request, from SearchTool's catalog and from what a Code Mode program can call, and a call to
  one fails as an unknown tool in any permission mode. Subagents inherit the list; a session's
  replaces the harness's whole. `RunOptions.disabledTools` / `RunnerConfig.disabledTools` carry it
  for a run. Before this, only the built-in palette could be narrowed (`tools`, an allow-list), and
  a capability's or an MCP tool could only be denied at call time while still being offered.
- `SessionBindings.extraTools`: tools a session's default agent gets on top of the ones its profile
  picks — a host's own actions, run in process instead of through an MCP server. They are the root
  agent's own tools: offered directly (never deferred, never in a Code Mode catalog) and not handed
  to subagents. `bindings.tools` only replaced the palette the profile picks from by name, so a
  tool the profile does not name could not be added. A restore must hand them in again
  (`SessionDependencyMissingError` otherwise); a name the profile already uses is an error; with a
  complete `agent` they are refused like the other default-agent options.
  `BuildAgentOptions.extraTools` does the same for `buildAgentFromProfile`.

## [0.1.0-alpha.34] — 2026-11-14

### Fixed

- MCP servers were never told the workspace. The client declared no capabilities, so a server
  that checks paths against MCP `roots` (chrome-devtools-mcp ≥ 1.6 saving a screenshot) fell back
  to the OS temp directory and refused every project path; and an stdio server with no `cwd`
  inherited the host's (`/` for an app launched from the Finder), so `test-results/shot.png`
  meant `/test-results/shot.png`. `McpServersCapabilityOptions.roots` (absolute directories) now
  declares the `roots` capability and answers `roots/list`, and an stdio server with no `cwd`
  starts in the first root. `WorkspaceMcpPool` passes each generation its directory;
  `defaultCapabilities` takes `mcpRoots` for the session's own servers (default:
  `workspaceMcp.workDir`). A process-wide set gets no roots, as before.

## [0.1.0-alpha.33] — 2026-11-14

### Added

- Sandbox-first `Environment.files`, `commands`, optional `pty`, and `sandbox` modules.
  Command handles expose pid, reconnect, streaming output, stdin, disconnect and termination;
  local environments accept a host-injected `node-pty` module. E2B supports native SDK files,
  PTY, resource metrics, renewal and native workspace fork.
- Durable command logs include exit sidecars. Background tasks persist process identity,
  restore completed results or reconnect verified live commands under their original task id.
  Foreground and Monitor output use handle subscriptions; local logs use file notifications.
- Active sessions renew sandbox TTL (`SessionOpenOptions.sandboxTtlMs`, default 10 minutes).
  Unsupported backends are probed once; renewal errors do not fail the turn.

- `Monitor` tool, part of `backgroundCapability`: a shell command whose stdout lines reach the
  model as events while it runs, as Claude Code's Monitor does. Lines are trimmed, blank ones
  dropped, one over 500 characters cut; lines within 200ms become one event, cut at 3000
  characters. Events are rate-limited by a token bucket (10, one more every 2s); dropped ones are
  counted in a notice before the next event, and 30s of unbroken suppression stops the monitor.
  `timeout_ms` defaults to 5 minutes and is capped at 30; expiry ends the task as `timed_out`
  with the event count. stderr goes to its own log and never becomes an event. The task is a
  `process` task carrying `monitor` info (`MonitorTaskInfo`); its settle says how the stream
  ended (`stream ended` / `ended without producing output` / `script failed (exit N)` /
  `stopped` / expired) and names both logs. Permission is Bash's, under `Monitor(...)` rules.
- `BackgroundSpawner.spawnMonitor` and `BackgroundTaskSink.notify` (a running task's notice to
  the model); `BackgroundManager` implements both.

### Changed

- `auto` mode follows Claude Code 2.1.321's classifier. The judge's prompt is that version's base
  prompt with its rule set. The set has 1 HARD BLOCK rule (Data Exfiltration, which no user
  request clears), 71 SOFT BLOCK rules, each naming what the user must say to clear it, 16 ALLOW
  exceptions and 21 environment slots. Claude-only parts of the prompt are left out. The judge's
  reply also names the rule that matched (`<category>`, carried on `AutoApprovalVerdict.category`).
- `autoApproval` configuration has four sections: `allow`, `softDeny`, `hardDeny` and
  `environment`. Each replaces the built-in list, and a `"$defaults"` entry splices the built-in
  list back in. `deny` still works and is read as `softDeny`. `defaultClassifierRules()` returns
  the built-in lists.
- Breaking: when the `auto`-mode judge blocks a call, the call is refused and the reason goes back
  to the model. No one is asked. `AutoApprovalVerdict.decision` has a new `block` value for this;
  `escalate` now only means the judge could not decide. A person is asked on the 3rd block in a
  row or the 20th in all, and both counts then start over (`AUTO_MODE_DENIAL_LIMITS`). Any call
  that goes ahead resets the run.
- The judge's transcript has more in it. Each call carries a short id, and an outcome line records
  how it ended: `ok`, `error`, `rejected-by-user`, `blocked-by-permissions` or `automode-blocked`.
  The agent's last prose before a user message is included, so a terse "yes" has a referent.
  AskUserQuestion answers count as the user's words. A tool named like a transcript key
  (`user`, `assistant`, …) is printed bracketed. Refused calls record how they were refused on
  their result's `details` (`PermissionDenialDetails`), set through the new
  `AuthorizeToolExecutionResult.blockDetails`.
- The judge sees what an `Edit` removes as well as what it adds: `file_path`, `adds`, `removes`
  (first 4000 characters), `removesTruncated` and `replaceAll`.

- Breaking: `Environment` callers use `files` / `commands` / `sandbox`; flat methods are no
  longer part of the interface. Existing backend primitives remain on `BaseEnvironment` for
  subclass compatibility. `readTextFile` and `writeTextFile` now accept a `files` module.
  The root export keeps slash-command `CommandResult`; environment results are also exported
  as `EnvironmentCommandResult` (or `CommandResult` from the tools entrypoint).
- Writes create missing parent directories on every backend. Workspace materialization batches
  adjacent files while preserving declaration order across directory and git operations.
  Output limits apply per stream in UTF-8 bytes and no longer terminate commands.
- OS sandbox wrapping covers both `commands.run` and `commands.start`; sandboxed local
  environments reject injected PTYs. E2B SDK peer requirement is now `>=2.63.0`.

- A background settle (`background_done`) is queued on the steering channel, so it reaches the
  model at the next step boundary of the turn in flight — after that step's tool results — rather
  than when the whole turn ends. A turn that keeps calling tools no longer leaves a finished
  build unreported for its whole length. One that lands during the terminal step is answered in
  the same turn instead of starting another. The "waiting for input" stall notice goes the same
  way.
- An extension's `steer()` now goes on the steering channel as documented; it was filed as a
  follow-up, so it waited for the turn to end like `followUp()`.
- Bash: a foreground command that starts with `sleep N` (N ≥ 2s) is refused with a pointer to
  `run_in_background` and Monitor, when the background capability is there. The description
  says to wait for notifications instead of polling, and how to choose between
  `run_in_background` and Monitor.

- A background task's completion notice now carries what the model would otherwise have had
  to fetch, as Claude Code's does: a sub-agent's final answer and a workflow's report ride in
  `<result>` (a workflow's capped at 8000 characters; the whole of a longer one is saved to a
  task log the cut names); a command's names its log for `Read`; a question's answer rides
  whole, no longer cut at 8000 characters. `AgentBackgroundTaskInfo` and
  `WorkflowBackgroundTaskInfo` gain `result`, persisted with the task so a notice resent after a
  crash carries it too; `AgentRunOutcome` / `WorkflowRunOutcome` are what their runs resolve
  with. Tool acks and descriptions say to wait for the notice instead of polling.

### Removed

- The `BackgroundOutput` tool and `backgroundOutputTool` — Claude Code dropped its equivalent
  (`BashOutput` / `TaskOutput`). A running sub-agent or workflow can no longer be peeked at by
  the model; hosts still read any task's output with `BackgroundManager.readOutput` /
  `readOutputDelta`.

### Fixed

- A repository could tell the `auto`-mode judge what is safe. `permission.autoApproval` in the
  project or local `config.toml` (`<repo>/.agents/`) was merged into the judge's rules, so a cloned
  repo could ship ALLOW exceptions or trusted domains for itself. Only the user tier is read now.
  The dropped copies are listed on their layer (`ResolvedLayer.ignored`).

- The background e2e deleted the real `~/.operon/tasks` (its log-directory test removes the
  directory on purpose), taking the logs of background commands running in other sessions with
  it. It runs on a throwaway home now.

- A managed worker could release its session in the window between a background task settling
  and its notice being queued (a persist await sits between the two), stranding the notice in a
  closed session — the wake run's answer was journaled but never told. A settled task now stays
  on the active list until its terminal effects fire, and the worker re-checks for a queued
  notice or a starting wake run before it releases.

## [0.1.0-alpha.32] — 2026-11-13

### Added

- `harness.readSessionMessages(id, { limit?, before?, address? })` reads a session's transcript
  without opening it: a closed session stays closed (no instance, no capabilities, no recovery, no
  open listener). It reads what happened — messages a compaction summarized away included, each
  message once, the compaction as a marker — in pages newest first, chained by `next`. An open
  session is read through its own store after pending appends land. The page reader is
  `readTranscriptPage(store, options)` in `operon-agents-core`, with the `Transcript*` types.
- The harness half of an extension gets `host.readSessionMessages`, the same read.
- `PeerNetwork.getMemberHistory(agentId, options?)` reads a roster agent's transcript by roster id
  without waking it (`operon-agents-peers`). A custom extension enables it by passing
  `readSessionMessages` to `createPeerNetwork`; `peers()` wires it.
- `peers(options, { uses })` takes its options as a function of the extension's host as well as a
  constant; a reload re-runs it (`operon-agents-peers`).
- The `Team` tool advertises the spawnable teammate types up front — their keys and what each is
  for — in its description and the spawn `type` parameter, so a lead picks a configured type
  instead of guessing one and learning the list from the error (`operon-agents-peers`).
- Extension settings. A file extension's `manifest.json` can declare `settings`, a JSON Schema
  subset (`type`, `properties`, `required`, `additionalProperties` + `propertyNames.pattern`,
  `items`, `enum`, `default`, `title`, `description`, `minimum`, `maximum`, `maxLength`, `pattern`,
  `format: "model" | "permission-mode"`, `x-multiline`, `x-order`). Any other keyword makes the
  manifest unusable. The extension reads the value as `host.settings` and `ctx.settings`, resolved
  against the schema: defaults fill gaps, unknown keys are dropped, and an invalid field falls back
  to its default and is reported. `harness.extensions.getSettings(id)` and `setSettings(id, value)`
  read and write it, also for an extension that is not loaded. `list()` includes it. A write is
  validated (`ExtensionSettingsInvalidError` with per-path `issues`; nothing stored), then reloads a
  loaded extension without interrupting its sessions. Values live in
  `<extensionDir>/.settings/<id>.json`, apart from the extension's `dataDir`; replace the store with
  `createHarness({ extensionSettings })`. `validateSettingsSchema`, `resolveSettings` and
  `validateSettings` are exported from `operon-agents/advanced`.
- `host.createSession({ from, inherit: ["model"] })`: the session an extension creates takes the
  current model of the session it is created from, unless its `config.model` names one.
- Teammates get their defaults from `peers()` itself (`operon-agents-peers`). The member protocol
  (`DEFAULT_MEMBER_INSTRUCTIONS`; replace or drop it with `memberInstructions`) and a type's
  `instructions` are appended to the system prompt. The title defaults to
  `` `${name} · ${typeTitle}` ``. A type without a model inherits the lead's current one. A type's
  `description` is shown on the roster.
- `teammateOf(session)` tells a host whether a session is a teammate and which one
  (`operon-agents-peers`), so it can find teammates in `harness.onSessionOpened`. A listener there
  that throws rolls the spawn back.
- `PEERS_SETTINGS_SCHEMA` and `peersOptionsFromSettings(settings)` let a `peers` bundle be configured
  by its own settings (budget and teammate types) instead of a host service (`operon-agents-peers`).

### Fixed

- A spawn whose session failed to open no longer keeps the teammate's name taken, so a retry under
  the same name works (`operon-agents-peers`).
- A create whose `resolveSession` returned a `config` stored nothing, so a session an extension
  created lost the extension's parameters (a teammate's seat and prompt) the next time it was
  opened. A create now stores what it was asked for. The host's resolved config is still not
  stored, and a reopen still keeps the setup the session had.

## [0.1.0-alpha.31] — 2026-11-12

### Added

- A session's setup is data. `createSession`, `resumeSession` and `forkSession` take `config`, a
  `SessionConfig`: model, the names of registered tools and agents, MCP servers, skills, hooks,
  permission, extension parameters, subagents and limits. A field given replaces the harness
  default, a field left out inherits it, `false` turns a capability off and an empty collection
  means none. It is validated strictly (an unknown key is an error) and stored with the session,
  so `resumeSession(id)` needs none of it repeated. Only what a session was explicitly given is
  stored: every other field follows the harness's current defaults.
- `createHarness({ config })` takes a `HarnessConfig`: `defaults` (a `SessionConfig`), a `policy`
  no session can override (`strictIsolation`, `allowedMcpTransports`, `allowInlineMcpSecrets`,
  `permission.allowedModes`, `permission.rules`) and the process settings. `loadHarnessConfig()`
  reads it from the `config.toml` tiers and `normalizeHarnessConfig(data)` builds it from the same
  shape held anywhere else, so configuration written in code, in a file or in a database is one
  object on one path. The file schema gains `model`, `agent`, `tools`, `appendSystemPrompt`,
  `extensions`, `skills`, `subagents`, `policy`, `eventPublication` and `workDir`
  (`operon-agents-core`). The harness reads no file on its own.
- `bindings` on the same three calls carries the live objects one open runs on: `environment`,
  `mcpCredentials`, `context`, and an `agent`, `model` or `tools` built in code. They are never
  stored. `bindings.release()` is called exactly once, when the session closes or its open fails.
- `createHarness({ resolveSession })` supplies what the harness cannot know, once for every
  session being assembled (created, restored or forked, by the host, a remote client or an
  extension): live objects, and optionally the configuration itself, which is then final and not
  stored by the harness. It is told the operation, who asked, the session's identity, the source
  of a fork or of an extension's create, and what is stored. Throwing refuses the open.
- `harness.onSessionOpened(listener)` runs for every session after it is assembled and before it
  can start a run, whichever way it was opened. The function it returns runs when that instance
  closes; throwing refuses the open. A session is held from birth until its listeners are done, so
  a message queued meanwhile starts its run only afterwards.
- `createHarness({ registry: { tools, agents } })` names the code a configuration refers to.
  `harness.defaults` and `harness.policy` expose what sessions start from and cannot override, and
  `session.config` / `session.requires` what one session was assembled with.
- `SessionDependencyMissingError`: a session created on a kind of live object (a sandbox, a
  credential provider, an agent built in code) that nobody provides when it is reopened or forked.
  The harness no longer substitutes a default, such as a local environment for a missing sandbox.
  A session stored before this release has no record of what it ran on, so it is not checked and
  still falls back as before: a host with sandboxes keeps passing `bindings` on a restore, or
  registers `resolveSession`, until its older sessions have been reopened once.
  `SessionPolicyViolationError`: a configuration outside the harness's policy.
- app-server: `session/new` and `session/fork` accept `config`, validated by the same schema and
  checked against the server's policy. The `operon-app-server` binary reads the `config.toml`
  tiers under `--home` and the working directory, with its flags laid over them; `--no-config`
  skips the files, and `--permission auto` is accepted.
- `ExtensionDefinition.forkParams: "drop"` keeps an extension's per-session parameters out of a
  fork, for parameters that identify one session. `host.createSession({ from })` in a `harness`
  half names the session the new one is created on behalf of.
- `defaultCapabilities({ session: ctx })` builds the standard bundle for the session a
  `sessionCapabilities` factory is called for: the MCP servers, skills and hooks its configuration
  names, the transports policy allows, its isolation and its credentials all come from that
  context, so a factory that only adds to the bundle cannot drop one of them. It also takes `mcp`
  and `skills` on their own, and `mcpTransportFactory`. `HarnessInfrastructure.mcpServerConfigs`
  lets a session whose configuration names one of the process's servers view that connection
  instead of opening its own.
- A session's thinking level is stored with it (`session:thinking`), like its model and its
  permission mode: `setThinking`, or a `thinking` in its configuration, survives a restore
  (`operon-agents-core`).
- Live previews on the managed event stream: a connection opened with
  `event_deltas[]=agent.message` (`sessions.events.stream(id, { event_deltas })`) also gets
  `event_start` / `event_delta` while a message is generated, under the id the buffered
  `agent.message` then carries. Previews are best effort and never persisted
  (`operon-managed-agents`).
- Managed sessions emit `span.model_request_start` / `span.model_request_end` for each model
  request, as Claude Managed Agents does. The end comes after the request's `agent.message` and
  carries `model_usage`; `is_error: true` marks a request that produced no message (failed,
  retried, cut short), so a client can close a preview that will not be reconciled
  (`operon-managed-agents`).
- A `user.custom_tool_result` answering a paused `AskUserQuestion` reaches the tool as an answer
  to each question it asked, marked freeform, instead of as a bare string
  (`operon-managed-agents`).

### Changed

- `RunResult` is a union discriminated on `status`. `interruptions` exists only on an interrupted
  result and is always set, `guardrail` only on a blocked one, and `outputParsed` and
  `outputParseError` only on a completed one, so a run cut short is no longer parsed. An `error`
  result now carries `error.message`.
- `outputParsed` is typed from the agent's `outputType`, through
  `createSession({ bindings: { agent } })` (and the same on `resumeSession` / `forkSession`) and
  `Runner.run`. `outputType` must have a `parse` method.
  An agent built by `defineAgent` with handoffs has `unknown` output, because another agent may
  give the final answer.
- `defineTool` is the one way to build a tool: pass `execute` for the simple form or `resolve`
  for full control. Its schema field is `parameters`, replacing `params`.
- `HarnessSession.resume(answers)` is now `HarnessSession.respond(answers)`, leaving "resume" to
  mean reopening a conversation with `resumeSession`.
- Per-extension session parameters are `config.extensions` (`createSession({ config: {
  extensions: { [id]: … } } })`), replacing `params`. An extension still reads its own value as
  `ctx.params`. They are stored in the session's setup (`session:config`); a session stored before
  that is still read from the old `extensions:params` key.
- Extension host actions `newSession` and `fork` are now `createSession` and `forkSession`.
- `registerTool` validates arguments against a plain spec's JSON Schema before `execute`, and a
  schema that cannot compile fails at registration.
- A session with no permission mode configured runs in `workspace` instead of `yolo`, as does
  the app-server binary. `permission` in a configuration holds `mode`, `rules` and `autoApproval`;
  the judge the `auto` mode consults is `createHarness({ autoApprover })`.
- `followUp` always returns a receipt and starts a run on an idle session. While a run is going, a
  follow-up gets a run of its own after the current turn, so the current run's result stays its
  own. Prompts and follow-ups run in arrival order.
- `steer`, `followUp`, `steerTo` and `prompt` refuse a closed session or one waiting for an answer
  with `SessionClosedError` or `SessionInterruptedError`. `steerTo` throws
  `SteerTargetNotFoundError` instead of returning `undefined`. Harness failures use
  `HarnessClosedError`, `HarnessBusyError`, `HarnessConfigError`, `SessionNotInterruptedError` and
  `SessionBusyError` in place of plain errors.
- Messages sent with `steer` and `followUp` go through input guardrails. A refused one is dropped
  and reported, and the run continues.
- `cancel` drops the user's queued `steer` and `followUp` messages, reported as a new
  `steer.discarded` event. Cron and background messages stay queued.
- `resumeSession(id)` with no options gets the session: a loaded one is returned as it is, a load
  in flight is joined (every caller gets the same instance or the same error), and otherwise it is
  restored from what is stored with it, the harness defaults and `resolveSession`. Given options
  it only restores an unloaded session, and throws `SessionAlreadyLoadedError` or
  `SessionAlreadyLoadingError` rather than apply them to an instance that exists. A `config` given
  on a restore replaces the stored setup. An explicit `permission.mode` beats the stored one, and
  a `provider/model` id is remembered with the session. `getSession` returns neither a session
  that is still opening nor one that is closing.
- A `closeSession` that lands while that session is being loaded cancels the load: whoever awaits
  it gets `SessionClosedError` instead of a handle that is already closed.
- A failed `createSession` or `forkSession` removes the record it made, so no empty conversation
  or orphaned copy is left in `listSessions`. A failed restore leaves the record alone.
- A session an extension creates takes the working directory and owner of the session it acts
  from, goes through `resolveSession` and `onSessionOpened` like any other, and is refused when
  that session runs in an environment of its own and none is supplied for the new one. A fork
  never inherits its source's environment. Extension `createSession` / `forkSession` take
  `{ title?, config? }`; a `harness` half's `createSession` rejects an option it does not know.
- `session.config.mcp` is the complete set of servers a session sees, not an overlay on the
  harness's: a session that names its servers sees exactly those, and `mcp: false` gives it none.
  Where a connection comes from (the process's shared set, a directory pool, the session's own) no
  longer decides what is visible. A host that wants the old union builds it and passes the result.
- `WorkspaceMcpPool` keeps one set of connections per directory and configuration, each idling on
  its own clock, so two sessions in one directory that see different servers no longer evict each
  other's connections.
- `AppServer` wires sessions through `onSessionOpened`: every session the harness opens is
  forwarded, including one an extension created, and unwired when that instance closes.
  `initialize` reports the harness's allowed permission modes. Concurrent `session/resume` and
  `session/close` are the harness's to settle; a close during a restore cancels it.
- peers: a teammate is created on behalf of its lead (the lead's directory, owner and execution
  boundary; the host's `resolveSession` is told its source), `teammates` entries are
  `{ title?, workDir?, ownerKey?, config? }`, a spawn request carries `creatorSessionId`, and a
  fork of a teammate does not take its roster seat (`operon-agents-peers`).
- A multi-tenant `SessionWorker` refuses a session opened on its harness by anything but the
  worker itself, since it would hold no lease. It requires `config.policy.strictIsolation: true`
  and `config.eventPublication: "committed"` on the harness and refuses to construct without
  them, instead of passing both on every open. `ManagedAgentRegistry.resolve` returns
  `{ config?, bindings? }` — the session's configuration and its live objects — in place of
  `agent`, `createOptions` and `resumeOptions`; the worker passes both on every open
  (`operon-managed-agents`).
- The local preset takes `config` (a `HarnessConfig`) and, given none, reads the `config.toml`
  tiers under `homeDir` and the working directory itself. It honours the harness's
  `policy.strictIsolation` and a session's `mcpCredentials`, builds MCP, skills and hooks from the
  session's configuration, and lets a session store inline MCP secrets
  (`policy.allowInlineMcpSecrets`), which other hosts refuse.
- Passing `modelSettings`, `tools`, `appendSystemPrompt` or `maxStepsPerTurn` beside a complete
  `agent` to `createHarness`, `createSession`, `resumeSession` or `forkSession` throws `HarnessConfigError` instead
  of being ignored.
- `Edit` and `Write` no longer require a prior `Read` of an existing file, and no longer refuse
  a file that changed on disk since it was read. Models often read files through `Bash`, and
  forcing a second `Read` gained nothing: `Edit` matches `old_string` against the file as it is
  now, so an edit made from an outdated view fails to match instead of landing in the wrong
  place. A repeat `Read` of an unchanged file now returns its content instead of a
  "file unchanged" stub. The stub could point at a `Read` result that a context compaction had
  already removed.
- `Environment` has one write member, `writeBytes`. Backends implement `writeBytes` directly
  instead of the protected `writeBytesRaw` that `BaseEnvironment` used to wrap. Text goes through
  the `writeTextFile(environment, path, text, { lineEndings })` helper, next to `readTextFile`
  (`operon-agents-core`, `operon-sandbox`).
- `Write` no longer stats the target before writing. The parent directory is checked only when
  the write fails, so a write on a remote backend takes one round trip instead of two.

### Removed

- The flat session options on `createHarness`, `createLocalHarness`, `createSession`,
  `resumeSession` and `forkSession`. What is data moved into `config`, what is a live object into
  `bindings`, and what a host states once into `createHarness`:

  | Was | Is |
  | --- | --- |
  | `model` (an id) / `model` (a `ChatModel`) | `config.model` / `bindings.model` |
  | `modelSettings`, `appendSystemPrompt` | `config`, same names |
  | `agent`, `context`, `tools`, `environment`, `mcpCredentials` | `bindings`, same names; an agent or tool registered in `registry` is named in `config.agent` / `config.tools` |
  | `subagentProvider: null` / an object | `config.subagents: false` / `bindings.subagentProvider` |
  | `workflowTool`, `maxConcurrentSubagents` | `config.subagents.workflowTool` / `.maxConcurrent` |
  | `permission.mode`, `permission.rules` | `config.permission` |
  | `permission.autoApprover` | `createHarness({ autoApprover })` |
  | `maxTurns`, `maxStepsPerTurn` | `config.limits` |
  | `mcpServers` (an overlay) | `config.mcp.servers` (the complete set) |
  | `extensionParams` | `config.extensions` |
  | `strictIsolation`, `eventPublication` (per open) | `config.policy.strictIsolation`, `config.eventPublication` (on the harness) |
  | `workDir` on `createHarness` | `config.workDir` |

  On `createHarness` the session fields live under `config.defaults`. A removed or unknown option
  is a `HarnessConfigError` that names where it lives now, not a silent no-op: a `permission` or a
  `strictIsolation` that quietly stopped applying would be a boundary that quietly stopped
  existing. `SessionCapabilityContext.mcpServers` is gone with the overlay; a factory reads
  `ctx.config.mcp`, or passes the context to `defaultCapabilities({ session: ctx })`.
- `createHarness({ sessionHost })` and `AppServerOptions.resumeSession`. A host supplies what a
  restored session needs through `resolveSession` and wires sessions in `onSessionOpened`; the
  harness, not the host, joins concurrent restores.
- The `operon-agents` root no longer re-exports the whole core. It lists what applications use.
  Everything else moved to `operon-agents/advanced`, built-in tools to `operon-agents/tools`, and
  engine details such as `setHarnessCloseTimeoutsForTest`, `closeOrphanedTurns` and the cron clock
  helpers to `operon-agents/internal`. The `llm`, `mcp`, `protocol`, `tools`, `tracing` and
  `telemetry` namespaces are gone in favor of the subpaths of the same names.
- `tool()`, replaced by `defineTool`. The `ToolDef` type is replaced by `FunctionToolDef` and
  `ResolveToolDef`.
- `RunResult.interruption` and the `RunInterruption` type. Use `interruptions`.
- The file freshness ledger: `FileFreshnessLedger`, `checkFreshness`, `LEDGER_MAX_ENTRIES`,
  `FILE_NOT_READ_MESSAGE`, `FILE_MODIFIED_MESSAGE`, `FILE_UNCHANGED_STUB` and their types,
  `ToolResolveContext.fileLedger` / `ToolRunContext.fileLedger`, and `SessionPort.fileLedgerFor`.
  The `FileVersion` and `LineEndings` types and `WriteTextResult.version` are gone too, along with
  the `BaseEnvironment.versionAfterWrite` hook that filled it in (`operon-agents-core`,
  `operon-sandbox`). The helpers `fileVersionFromInfo`, `normalizeForCompare` and
  `hashFileContent` are no longer exported from `operon-agents-core/internal`.
- `Environment.writeText`, `WriteTextOptions` and `WriteTextResult`. Use `writeTextFile`; text
  is always written as UTF-8. The unused protected `BaseEnvironment.decodeText` is gone too
  (`decodeText` stays on `operon-agents-core/internal`).

### Fixed

- A session closed by anything other than `session/close` and reopened over the app-server lost
  its event forwarding and approval handlers, because wiring was remembered by session id.
- A permission mode given when a session was created is the one it is restored with. It used to
  be remembered only after a runtime `setPermissionMode`, so a restore fell back to the harness's
  default. Overriding only `permission.mode` on a session no longer drops the harness's rules.
- A turn's id counts up over the whole life of its session (`<session>-t1`, `-t2`, `-t3`). The
  number came from a counter that starts over with every run, so the first turn of every prompt
  was `-t1`. Anything keyed by turn was affected: the peers `maxOutboundPerTurn` budget was spent
  once for the whole session instead of once per turn. The count is read back from the
  `turn.started` records already in the log, and a checkpoint carries it for the turns behind it,
  so nothing new is stored. A session created before this goes on from the turns its newest
  checkpoint can still see (`operon-agents-core`, `operon-agents-peers`).

## [0.1.0-alpha.30] — 2026-11-10

### Changed

- Each harness exposes a `ModelManager` for registering providers and resolving chat and
  decision models. Sessions can select models by `provider/model` ID and resolve them at
  runtime, including after a provider registration changes.
- Session options can replace harness defaults for the model, settings, tools, prompts,
  permissions, and subagents. Workflow calls can also name a model for a child agent.
- The unmaintained terminal client is excluded from workspace builds.

### Removed

- `ModelManager` replaces `ModelRuntime`, `createModelRuntime`, `resolveChatModel`,
  and `resolveDecisionModel`. A model descriptor passed to `defineModel` now takes
  a `manager`.

## [0.1.0-alpha.29] — 2026-11-10

### Changed

- Applications use the `operon-agents` entry point and resolve configured models with
  `resolveChatModel` and `resolveDecisionModel`. The `operon-agents/core` entry point
  and the core `ProviderManager` configuration API were removed.
- Model requests use pi's `systemPrompt` and `reasoning` fields and support per-request tool choice,
  sampling parameters, cache retention, and metadata.

### Fixed

- `Read` accepts integer strings for line offsets and counts. Tool validation errors now
  identify the invalid fields and describe union alternatives.

## [0.1.0-alpha.28] — 2026-11-10

### Added

- Auto approval can use a catalog decision model to assess tool calls. The decision judge asks
  for confirmation when the model is uncertain, unavailable, or times out (`operon-agents-core`).
- `ProviderManager.resolveReviewModel` and `createAutoApprover` let callers use the same model
  setting for chat and decision judges (`operon-agents-core`).

## [0.1.0-alpha.27] — 2026-11-09

### Fixed

- MCP accepts raw host configuration, including command-only and URL-only entries and the
  `sse` transport alias. Invalid entries fail individually, and transport restrictions apply
  to the normalized configuration (`operon-agents-core`, `operon-agents`).
- The LLM auto-approver leaves temperature at the provider default so providers such as Mistral
  can accept classifier requests (`operon-agents-core`).

## [0.1.0-alpha.26] — 2026-11-09

### Changed

- pi's built-in request retries are off. `streamWithRetry` now retries a request that fails before
  its response starts, and reports each wait through `turn.step.retrying` (`operon-agents-core`).
- These retries back off exponentially from 1s to 5 minutes and honor `Retry-After` and rate-limit
  reset headers. `ModelConnection.maxRetries` defaults to 10 and `maxRetryDelayMs` to 5 minutes; a
  server asking for longer fails the request at once. Bedrock is now covered (`operon-agents-core`).
- Compaction and the LLM auto-approver retry through the new `completeWithRetry`
  (`operon-agents-core`).

### Added

- `CallOptions.onHttpExchange` reports the status and headers of every HTTP request, failed ones
  included, on the APIs that accept a custom `fetch` (`operon-agents-core`).

## [0.1.0-alpha.25] — 2026-11-09

### Changed

- A request that fails before its response starts (429, 408, 409, 5xx, connection failures) is
  retried inside the provider call, honoring `Retry-After`. `ModelConnection.maxRetries` defaults
  to 8; 0 turns these retries off. Bedrock and `pi-messages` do not read it (`operon-agents-core`).
- `streamWithRetry` only recovers a response that failed after it started (`operon-agents-core`).

### Removed

- `classifyError`, `isRetryableGenerateError` and `RetryHint` (`operon-agents-core`).

## [0.1.0-alpha.24] — 2026-11-09

### Added

- `recoverOrphanedTurns` closes turns a previous executor left open, without opening the session
  (`operon-agents-core`).

### Changed

- `Runner.run` and `runStream` reconcile abandoned lifecycle frames before a session's first run,
  under its run lock. `Session.open` alone never closes unfinished turns (`operon-agents-core`).
- `closeOrphanedTurns` now lives in `operon-agents-core`; `operon-agents` still re-exports it.
- Upgraded `@earendil-works/pi-ai` to 1.5.0. Its Mistral catalog now matches the API for
  `mistral-large-4`: low, medium and high, and no `reasoning_effort: "none"`.

## [0.1.0-alpha.23] — 2026-10-19

### Changed

- Inside a RunCode program, a tool whose name is not an identifier is declared and listed under
  its script name (`mcp__plugin-linear__list_teams` → `tools.mcp__plugin_linear__list_teams`), so
  the name never parses as a subtraction; the real name still works in brackets
  (`operon-code-mode`).
- Reading a name cut at such a character (`tools.mcp__plugin-…`) says so and lists the names to
  write instead; other near misses rank by how much of the name matches (`operon-code-mode`).

## [0.1.0-alpha.22] — 2026-10-19

### Changed

- **Breaking:** inside a RunCode program, a call to a tool that declares `outputSchema` resolves
  to its structured result instead of its text, typed `Promise<T>` from that schema;
  `renderToolDeclarations` no longer takes `returnType` (`operon-code-mode`).
- Reading a tool that does not exist (`tools.read`) throws at once with close matches; use
  `"X" in tools` to test for one (`operon-code-mode`).
- RunCode puts the program's return value first and its `console.log` lines after it under
  `Logs:` (`operon-code-mode`).

### Added

- `ToolSchema.outputSchema` and `ToolResult.structured`; MCP tools carry the server's
  `outputSchema` and `structuredContent`, and extension tool specs can declare `outputSchema`.
  Neither reaches the model (`operon-agents-core`, `operon-agents`).
- `searchTools()` matches carry `description`, like `ALL_TOOLS` entries (`operon-code-mode`).

## [0.1.0-alpha.21] — 2026-10-19

### Fixed

- Bash no longer declares stream devices as file accesses: `2>/dev/null` (and `/dev/stdout`,
  `/dev/stderr`, `/dev/fd/N`, …) counted as a write outside the working directory, so `workspace`
  mode asked for approval on ordinary commands. Values of options such as `head -n 100` are no
  longer read as file paths either (`operon-agents-core`).

## [0.1.0-alpha.20] — 2026-10-19

### Fixed

- The context-window breakdown (`getContextBreakdown`) counts each step's request as it was
  sent, after every `model.request` hook, instead of the tool list before them. With Code Mode
  hiding the MCP catalog, the report showed the whole catalog as still in context
  (`operon-agents-core`).

## [0.1.0-alpha.19] — 2026-10-19

### Changed

- **Breaking:** Code Mode's `mode` option is now `hide` — which tools only a program can reach —
  and the default changed. `hide: "catalog"` (new, the default): for models without native
  deferred tool loading, MCP tools leave the request and RunCode declares a budgeted slice of them;
  with SearchTool in the request, or nothing to hide, RunCode steps aside. `"none"` is the old
  `"both"` (pass it to keep using Code Mode for orchestration), `"all"` the old `"only"`
  (`operon-code-mode`).

### Added

- `searchTools()` inside a program: the full declarations of the tools that best match a query
  (`operon-code-mode`).
- `searchDeferredTools`, the keyword search behind SearchTool, is exported (`operon-agents-core`).

### Fixed

- A nested tool call (inside RunCode) that needs approval is asked of the live approver in place,
  instead of pausing the whole run; its `tool.call.started` is published before the question
  (`operon-agents-core`).

## [0.1.0-alpha.18] — 2026-10-16

### Changed

- Upgraded `@earendil-works/pi-ai` to 1.3.0. Tools loaded mid-conversation on Claude are now
  defined inside their `tool_addition` block instead of as `defer_loading` entries of the
  top-level tool list (`operon-agents-core`, `operon-agents`, `operon-managed-agents`).

## [0.1.0-alpha.17] — 2026-10-16

### Added

- `SessionSummary.usage`: the root agent's running token usage, readable from the repository
  without opening the session (memory, disk, Postgres, Redis). `Session.usage` is the same total
  in an open session (`operon-agents-core`).

- `McpCredentialProvider` and `mcpCredentials` on `createSession` / `resumeSession`: a host hands
  an http MCP server its credential per session and per connect — the seam a per-user vault is
  built on. On a 401 the provider's `invalidate` is called and the connect retried once. A
  config's own `headers` / `bearerTokenEnvVar` still win; the OAuth service is asked only when
  the provider gives nothing (`operon-agents-core`, `operon-agents`).
- Managed registries are told whose session they resolve for:
  `resolve(ref, { sessionId, ownerKey, metadata })`, by the service at create and by the worker
  on every open. A one-argument `resolve` still satisfies the interface
  (`operon-managed-agents`).
- `strictIsolation` on session open and in `defaultCapabilities`: nothing process-shared reaches
  the session, MCP is http-only, and `bearerTokenEnvVar` is refused. `Harness.processSharedParts()`
  lists what the `harness` hook built for the whole process (`operon-agents`).
- `docs/server-profile.md`: what a managed host may decide, and what it may not get wrong.

### Changed

- **Breaking (log format, wire version 3):** reopening a session reads `main` from its newest
  checkpoint instead of replaying the whole log. `context.apply_compaction` now journals the kept
  tail (`kept`, `keptOrigins`) instead of a `cutoff`. Logs with an older compaction record are
  not upgraded and fail to replay (`operon-agents-core`).
- **Breaking:** session and capability state are no longer read from the log. Each stateful
  capability declares `Capability.durableState` (`snapshot` / `restore(address, value)`) and calls
  the new `SessionContext.persistState(address)` after every change; the session stores the value
  under `durable:<capability>:<address>` in the store's key/value state, and a reopen or an attach
  reads it back — whenever the history was last compacted, and whether or not the capability was
  open then. The session's runtime permission state and running usage are stored the same way
  (`session:permission`, `session:usage`). `GoalStore` / `PlanMode` / `TodoStore` `reconstruct`
  are replaced by `restore`, their journal hooks by `attachPersistence`, and
  `GoalStore.recordTurn` by `accountTurn`; `PlanMode.exit()` is now async and, like `enter()`,
  waits for the write. `permission.set_mode` and `permission.record_approval` are kept as audit
  only (see the audit shard, below). A subagent's todo list is restored when its shard is reopened to resume it, not at
  open (`operon-agents-core`).
- **Breaking:** audit records move out of the conversation log into the session's audit shard
  (`AUDIT_ADDRESS`, written with `appendAudit`, read with `readAudit` /
  `Session.getAuditRecords()`; each names the shard it concerns in `about`). That covers
  `permission.record_approval`, `permission.set_mode`, a capability's `SessionContext.record`
  entries (so `records()` no longer reads the whole log), extension attach/detach, and the
  engine's `dropped_partial` / `overflow_dropped` diagnostics. A read without an address —
  `readRecords()`, `readRecordPage`, `readSessionTails`, `Session.getRecords()` — leaves the
  audit shard out; a fork copies it. `ConversationContext.audit(body)` writes to it, and
  `flush()` waits for it. `usage.record`, `event.lifecycle` and `guardrail.blocked` stay in the
  log as durable events for `events.list`. `usage.record.sessionTotal` is removed — the catalog's
  `SessionSummary.usage` now follows the stored `session:usage` — and the unused `config.update`
  record type is gone (`operon-agents-core`, `operon-agents`).
- Reopening through the harness reads every shard from its own newest checkpoint
  (`readSessionTails`) for both `SessionProjection` and `Session.open`. A checkpoint carries its
  shard's lifecycle (`checkpoint["#frame"]`: live agent, open turn, in-flight tool calls, queued
  steers), so a tail-seeded projection — and the orphan-turn repair that reads it — matches a
  whole-log one. `SessionContext.logRecords` no longer returns the harness's preloaded records;
  it reads the whole log on first call (`operon-agents-core`, `operon-agents`).

- **Breaking:** `SessionWorker` runs multi-tenant by default and refuses a session whose
  environment does not come from the environment registry, a harness holding process-wide MCP
  connections or an OAuth service, MCP over stdio, and `bearerTokenEnvVar`; it opens every
  session with `strictIsolation`, and closes one a custom `session` hook connected over stdio
  anyway. Pass `profile: "single-tenant"` for a one-owner deployment (`operon-managed-agents`).

### Fixed

- An active goal no longer drives subagents: a subagent's stop was counted toward the goal and
  continued while the goal was active — and since a subagent cannot complete the goal, it ran
  until its turn limit. `StoppedStepContext.isRootAgent` now tells continuation hooks which frame
  stopped (`operon-agents-core`).
- Goal and plan-mode changes made outside the loop (`/goal pause|resume|cancel`, `/plan on|off`,
  the app-server `goal.*` methods) are journaled and survive a reopen (`operon-agents-core`).
- An approve-for-session grant earned inside a subagent survives a reopen (`permission.grant` in
  `main`) (`operon-agents-core`).

- A managed session's background task was declared `lost` by the next open. The worker closed
  the session when its turn ended, orphaning a task still running in it; it now keeps the
  session and its lease while a background task is live or a run is about to start
  (`operon-managed-agents`).
- A session opened with its own environment still received the harness's process-wide MCP
  connections and skill scan when the harness had no `session` hook: the default path did not
  pass `ownEnvironment`. It also dropped the session's own `mcpServers` (`operon-agents`).
- A `detachable` capability carrying `policies` is refused at open and at attach. The rule was
  documented and not enforced; a dropped permission rule fails open (`operon-agents-core`).

## [0.1.0-alpha.16] — 2026-10-09

### Added

- `WorkspaceMcpPool` and `defaultCapabilities({ workspaceMcp: { pool, workDir, servers } })`:
  sessions opened in the same directory (by real path) share one set of MCP connections instead
  of each spawning its own. Meant for a host that opens many conversations in one folder, like
  a desktop app. Each session's MCP capability borrows the set at `openSession` and gives it back
  at `closeSession` or on detach. After the last session leaves, the set stays up for `idleMs`
  (5 minutes by default) so the next session reuses it. A borrow with a different configuration
  builds a new set for new sessions; sessions on the old one keep it until they close. Sharing
  covers every pooled server, so a stateful one (a browser) is shared between those sessions; a
  session's own `mcpServers` stay private. The host creates the pool and closes it, typically
  from its `harness()` part's `close` (`operon-agents`).

## [0.1.0-alpha.15] — 2026-09-29

### Removed

- **Breaking:** OpenRouter's server-side `openrouter:tool_search` is no longer used, and
  `ChatModel.serverToolSearch` and `ToolSchema.deferLoading` are gone. What a search reveals
  lasts one HTTP request: OpenRouter returns only the query, ignores a replayed search item,
  `allowed_tools` and `additional_tools`, so after any tool round the next request no longer
  declares the tool. Measured on GLM, a failed `list_issues` was retried 0/6 times deferred
  against 6/6 loaded; DeepSeek guessed the arguments instead. A non-Claude model on OpenRouter
  now sends every tool up front. Claude through OpenRouter's Messages API keeps SearchTool
  deferral, whose loaded set lives in the transcript (`operon-agents-core`).

## [0.1.0-alpha.14] — 2026-09-29

### Fixed

- OpenRouter's server-side tool search now returns up to 20 tools per search instead of
  OpenRouter's default 5. A model read the truncated page as the whole catalog and concluded
  tools it could not see did not exist (`operon-agents-core`).

## [0.1.0-alpha.13] — 2026-09-29

### Added

- OpenRouter models on the Responses API (a provider with `type: "openai_responses"` and an
  `openrouter.ai` `baseUrl`) defer MCP tools through OpenRouter's server-side
  `openrouter:tool_search`, on any model: the tools are sent `defer_loading` and stay out of the
  prompt until the model searches for them, with no `SearchTool` round trip on our side. Adding a
  deferred tool mid-conversation keeps the cached prefix (`operon-agents-core`).

### Changed

- **Breaking:** upgraded pi to 0.87.1. A tool loaded through `SearchTool` is now declared to the
  model by a system message right after the load (pi's `toolsAdded`: Anthropic `tool_addition`,
  Responses `additional_tools` / tool search, Kimi `tools` messages) instead of by
  `ToolResult.addedToolNames`, which is removed. A call made before the tool was loaded no longer
  changes the request prefix. `LlmRequest.deferredTools` is removed; pi keeps deferred mode on
  itself (`operon-agents-core`).
- Deferred tools now need a model with native mid-conversation tool changes: Claude Opus 4.8 and
  newer (Sonnet 5 excepted, Sonnet 5.5 included, also through gateways such as OpenRouter),
  OpenAI GPT-5.4 and newer on the Responses API, and Kimi K3. Other models, including Sonnet 4.x
  and Haiku 4.5, send every tool up front (`operon-agents-core`).

## [0.1.0-alpha.12] — 2026-09-29

### Fixed

- A Codex plugin whose manifest doesn't name `mcpServers` or `skills` now loads the plugin's root
  `.mcp.json` and `skills/` directory, as Codex does. Many curated plugins (Vercel, Slack, Figma,
  Canva…) rely on this, and their MCP servers were never loaded (`operon-agents-core`).

## [0.1.0-alpha.11] — 2026-09-29

### Added

- MCP servers can declare a pre-registered OAuth client and scopes (`oauth` / `scopes` in
  `.mcp.json`), so providers without dynamic client registration, such as GitHub and Slack, can
  sign in (`operon-agents-core`).

### Fixed

- Codex-style snake_case keys in `.mcp.json` (e.g. `bearer_token_env_var`) are no longer dropped
  (`operon-agents-core`).

## [0.1.0-alpha.10] — 2026-09-29

### Fixed

- A local-harness session created with its own `workDir` and no `environment` now runs in that
  directory and scans skills there, instead of running at the harness's default `workDir`
  (`operon-agents`).

## [0.1.0-alpha.9] — 2026-09-29

### Added

- **A compaction request belongs to the frame that asked for it** (`operon-agents-core`).
  `beforeStep` runs for every agent in a session, so the single pending slot on
  `CompactionService` was consumed by whichever frame stepped next: a subagent would compact ITS
  context because the main agent asked, and the main agent's context stayed as it was with the
  request gone. `request`/`pending`/`cancel`/`consume` now take an address (defaulting to the
  root agent, which is what `session.controls().compact()` and `/compact` mean).
  `completedRevision` stays session-wide deliberately — it only invalidates a prompt-context
  cache, where being coarse costs one recomputation rather than a wrong answer.

- **Plan and goal tools are the root agent's** (`operon-agents-core`). A subagent could call
  `ExitPlanMode` — putting a plan up for approval to a human it is not talking to, and switching
  the whole session's mode, its parent's included — or rewrite the conversation's goal. `plan`
  now drops both of its tools for a non-root frame, and `goal` drops `UpdateGoal` /
  `SetGoalBudget` while keeping `GetGoal`, since knowing what the session is for helps a
  subagent do its part. Neither store was keyed: that state really is the session's, and this is
  a visibility question rather than an ownership one.

  **Breaking (types only)**: `ToolFilter` now receives a second argument,
  `ToolFilterContext { address, isRootAgent }` — it narrows the toolset for a turn and could not
  previously see whose turn it was. Existing one-argument filters keep compiling.

- **A todo list belongs to the agent writing it** (`operon-agents-core`). `TodoStore` is keyed by
  journal address instead of holding one list, so a subagent planning its own work no longer
  replaces the main agent's list — measured before the fix: the parent wrote two items, spawned a
  subagent, and the session's list became the subagent's one item, silently (the parent's own
  transcript still carried its last result, so nothing looked wrong until its next read, and the
  sparse `TodoListInjector` reminder would read another agent's list back to it).

  The store is still a single session-lived object: it owns nothing that needs closing, so it was
  never a resource. What is per-frame is the DATA, indexed by `ctx.address` — which every tool
  context already carries, and which the journal is already sharded by, so `reconstruct` folds
  each shard back into its own frame and resume restores both. New:
  `latestToolDetailsByAddress`. The rule this is the first application of — resources go in a
  scope, state gets a key — is written down in
  [docs/state-and-lifetime.md](./docs/state-and-lifetime.md).

- **A detachable capability's hooks can fail without failing the run** (`operon-agents-core`).
  `CapabilityContract` promised that a `detachable` capability's hooks are timed and isolated,
  but only extensions got that — through their own runtime. The assembler now wraps every hook
  of a `detachable` capability: each call has a budget (`Capability.hookTimeoutMs`, default 30s),
  and a throw or an overrun is announced as a `warning` event when it happens and read as "no
  opinion" (`undefined`), which every hook slot already treats as "carry on unchanged". An
  `invariant` capability's hooks are used as written. `CapabilityDiagnostic.phase` gains `"hook"`,
  and `assembleCapabilities` takes a `report` callback for mid-run diagnostics.

  The Runner no longer swallows a `beforeRun` hook's throw on top of that. It used to skip any
  failing input hook with a warning — an invariant one included, which its contract forbids. A
  detachable hook is isolated by the assembler anyway; an invariant one's throw now fails the run,
  with the run's capabilities stopped as for any other failure.

- **A capability reaches what only extensions could** (`operon-agents-core`). Four things an
  extension got from its own runtime are now plain parts of a capability, so a behaviour no
  longer has to be written as an extension to use them:
  - `SessionContext.state` — durable key/value state, partitioned by capability name. It lives
    under the `extension:<name>:` prefix extensions already used, so their state reads back.
  - `SessionContext.records()` / `record(name, data?)` — named records in the main
    conversation: earlier processes first, then this session's, never counted twice. `record`
    works at any point in the session, not only during a run.
  - `Capability.commands` — slash commands the capability adds to the session's command set.
  - `Capability.provider` — `headers` / `payload` / `response` hooks on the HTTP request. They
    compose across capabilities (and after any callback already in `providerOptions`) instead of
    the last writer silently replacing the rest, and a detachable capability's are isolated like
    its loop hooks, with `response` capped at 1s since it runs before the body streams.

  `SessionContext` is now built per capability — the three data members are its own view — so a
  hand-built context (tests) must supply them; `testSessionContext` does.

- **A capability can join or leave a session that is already open** (`operon-agents-core`).
  `Session.attachCapability(capability)` opens a `detachable` capability in a live session and
  `detachCapability(name)` closes and removes one. With no run in flight the change is immediate;
  otherwise it waits until the last run has stopped its capabilities, so a run never sees its set
  change under it and the next run assembles the new one. An attach rejects — leaving nothing
  behind — when `openSession` throws, when the name is taken or not a colon-free slug, or when the
  capability is `invariant` (its policies were folded into the permission manager at open, so it
  can neither come nor go). Nothing reaches the teardown of a closing session half-applied.

  To know when a run is over, the Runner now tells the session (`enterRun` / `exitRun`) — which
  also closed two ways a run could leak its started capabilities: a journal flush that failed at
  the end of the run skipped `stop()`, and a failure between assembly and the run's main body
  (replaying the conversation, writing the resume state) skipped the whole teardown.

- **Capability services replace the session facade** (`operon-agents-core`, `operon-agents`).
  `Session` had 34 methods that each looked a capability service up and forwarded one call to it
  — `session.createGoal`, `session.listSkills`, `session.stopBackgroundTask`, … — and
  `HarnessSession` wrapped every one of them again. Both layers are gone, replaced by one
  accessor per capability: `session.goal`, `session.plan`, `session.todo`, `session.task`,
  `session.skills`, `session.plugins`, `session.compaction`, `session.workflow` (REQUIRE tier:
  they throw naming the capability that provides them), plus `session.background` and
  `session.mcp` (PROBE tier, `| undefined`, because their listings legitimately degrade to empty).

  The operations moved to the services that own the state: `GoalStore.create/pause/resume/cancel/
  changeBudget`, `PlanMode.setEnabled`, `BackgroundManager.listSubagents/listWorkflows/
  reconcileSubagents`, `PluginManager.installSummary`. Event emission went with them — a goal
  transition announces itself because the store announces it, not because a facade method
  remembered to, so a caller reaching the store by any route gets the same events.

  Note that optional chaining does NOT guard a REQUIRE accessor: `session.goal?.x` still throws
  when the capability is absent. Feature-test with `session.service("goal")`.

  **Breaking**: every facade method listed above is gone; `session/invoke` over the app-server
  protocol now names operations as `"<service>.<op>"` (`"skills.listSkills"`).

- **MCP transport admission** (`operon-agents-core`, `operon-agents`). A host now states which MCP
  transports it is willing to run: `createMcpServers` and `mcpServersCapability` take
  `allowedTransports`, and `defaultCapabilities` takes
  `allowedMcpTransports`. Anything else is refused with `McpTransportNotPermittedError` while the
  server set is being BUILT, rather than when the connection is attempted — `attempt()` turns a
  failure into a `failed` status and a warning, which is right for "the server is down" and wrong
  for "this host will not run that". A server host should pass `["http"]`: an stdio server is a
  child process of the harness, so it does not follow the session's environment into a sandbox, does
  not survive the replica model a server is deployed under, and carries its secrets in process
  environment. Omitting the option keeps both transports, so nothing changes for a local host, and
  servers disabled with `enabled: false` are exempt. See `docs/architecture.md` §6.3 for which
  capabilities follow the environment and which stay with the host.

### Changed

- The MCP OAuth callback page is now Operon-branded, and a failed sign-in shows the reason (`operon-agents-core`).
- The MCP client name and the dynamic-registration `client_name` are now `Operon` (`operon-agents-core`).

- **Scopes and tokens are gone; a session is handed what it runs on** (all packages).
  `Scope`, `token()`, `Tokens`, `HarnessTokens` and the workspace tier are removed. Every object
  used to sit in a scope under a typed token and be found by walking up harness → workspace →
  session; in practice capabilities reached across that registry at 14 places, none of them for
  another capability's service, and the workspace tier cost a second set of lifetime rules, a
  second provision kind and a reference-counted hold on every open — to share MCP connections and
  a skill scan per directory instead of per process. There are now exactly two lifetimes:

  - **Process** — what `createHarness({ harness })` returns as `HarnessParts` (repository,
    logger, model runtime, default environment, one MCP connection set, one skill scan, tracing),
    plus each extension's `harness` half in `ServiceRegistry`. `HarnessParts.close()` is the one
    seam by which a preset tears down what it opened.
  - **Session** — what each capability opens. A capability is handed the session at
    `openSession(ctx: SessionContext)` (environment, store, events, steer, controls, logger, the
    memoized log) and publishes one `service`; `closeSession` runs in reverse open order, each
    under a deadline, failures isolated. A capability now declares a `contract`: `invariant`
    (permission, compaction — may not be absent, only these may contribute `policies`, a failed
    open fails the session and undoes what was already opened) or `detachable` (everything else).

  **Breaking**:
  - `Session.open(scope, opts)` → `Session.open(opts)`.
  - `createHarness({ harness: (scope) => …, workspace, session: (scope, ctx) => … })` →
    `{ harness: () => HarnessParts, session: (ctx) => Capability[] }`. There is no `workspace`
    hook, no extension `workspace` half, and no `workspaceKey`; a host that needs per-tenant
    isolation runs a harness per tenant.
  - A capability's `provides` entries become `openSession` / `closeSession` / `service`, and
    every capability states `contract`. Services are read as `session.service(name)` /
    `session.requireService(name)` or through the named accessors.
  - Test helpers: `testHarnessScope`, `testSessionScope` and `wireTestSession` are replaced by
    `sessionOptionsFrom` and `testSessionContext` (`operon-agents-core/internal`).

- **Each extension is its own capability** (`operon-agents`). The extension API is unchanged —
  `ExtensionDefinition`, `session(api, ctx)`, the `harness` half, `uses`, `params` and every event
  keep their shape. What changed is underneath: an extension used to be one of N guests inside a
  single `extensions` capability with its own handler table, timeouts, attach queue, state and
  command registry. Each is now mounted as its own `detachable` capability, named by its id, so it
  is assembled, isolated, attached and detached exactly like `goal` or `plan`; `ExtensionRuntime`
  keeps only the translation between the engine and the extension API. `attachExtension` /
  `detachExtension` are `Session.attachCapability` / `detachCapability` underneath, and an
  extension's state and records are the engine's per-capability data under the same
  `extension:<id>:` prefix, so existing sessions read back.

  **Breaking**:
  - `extensionsCapability(definitions)` returns `Capability[]` — spread it into `capabilities`.
    `extensionCapability(definition)` builds one.
  - `session.service("extensions")` is gone. `session.service(id)` is what that extension
    published with `api.expose` (as `extensionHandle(id)` always was).
  - An extension's id may not be the name of a capability the session already has (`goal`,
    `plan`, …): the session refuses to open, naming it, rather than one displacing the other.
  - `actions.record` journals into the session's main conversation rather than the shard of
    whichever frame was active, and works outside a run too.
  - `Capability.closeSession` receives why it runs: `"close"` or `"detach"`.

- **`mcpSessionCapability` is folded into `mcpServersCapability`** (`operon-agents-core`). The two
  had converged: the session one already handled "no shared connections to view" by owning its
  servers outright, which is exactly what the other did. The topology now follows from what the
  host passes — a view over `options.sharedServers`, its own controllers when there is no shared
  set, or the former overlaid by the latter. `configs` still means "the servers this session owns"
  in every case. Substitute `mcpServersCapability` for `mcpSessionCapability`; the arguments are
  unchanged.

- **`createLocalSession` is gone; use `createLocalHarness`** (`operon-agents`). It opened a harness
  per call and then dropped the reference, so nothing could ever close it: `session.close()` only
  unregisters the session from its harness, while the cron timer, the shared MCP connections and
  the rotating log handle all belong to the harness and come down in `harness.close()`. A
  single-session script now reads `const harness = await createLocalHarness({ … })`, then
  `await harness.createSession()`, and closes the harness at the end — `harness.close()` closes its
  sessions first, so it is the only call a script needs.

- **`Machine` is now `Environment`** (all seven packages). The type that says WHERE a session's
  tools run — its commands, its file I/O, the cwd paths resolve against — was called `Machine`,
  which reads as a host or a box. What a session is actually handed is an execution environment: a
  local process tree, an SSH connection, a vendor sandbox, a git worktree rooted in a copy. The
  rename is mechanical and complete, and ships with NO compatibility aliases — an alpha is where
  that is cheap. What to substitute:

  - `Machine` → `Environment`, `MachineFactory` → `EnvironmentFactory`, and every backend with them:
    `BaseMachine`, `LocalMachine`, `NullMachine`, `SshMachine` (+`SshMachineOptions`,
    `SshMachineExtraOptions`), `SandboxMachine`, `SandboxedLocalMachine`, `GitWorkTreeMachine`,
    `E2BMachine` (+`E2BMachineOptions`, `E2BMachineState`), `CloudflareMachine`
    (+`CloudflareMachineOptions`) — each `Machine` becomes `Environment`.
  - Tokens: `T.Machine`, `T.MachineFactory`, `T.WorkspaceMachineFactory`, `T.SessionMachineFactory`
    → `T.Environment`, `T.EnvironmentFactory`, `T.WorkspaceEnvironmentFactory`,
    `T.SessionEnvironmentFactory`.
  - The option, field and parameter spelled `machine` is now `environment`:
    `createSession({ machine })`, `new Harness({ machine })`, `HarnessSession.machine`,
    `ToolRunContext.machine`, `E2BWorkspace.machine`, `EnvironmentResolution.machine` (managed
    hosts), and the `SessionStore` state key `"machine"`.
  - Source files follow: `tool/machine*.ts` → `tool/environment*.ts`, `tool/support/machine-ops.ts`
    → `environment-ops.ts`, `{e2b,cloudflare}/machine.ts` → `environment.ts`, and
    `shared/sandbox-machine.ts` → `shared/sandbox-environment.ts`.

  One name had to move out of the way. The interface describing the OS and shell a backend runs on
  (`osKind`, `osArch`, `osVersion`, `shellName`, `shellPath`) was itself called `Environment`, held
  by a field named `osEnv`. It is now **`OsInfo`** on **`osInfo`**, and `detectEnvironment` is
  `detectOsInfo`. That is what it always described — platform facts about a backend, not the
  environment a session's tools run in — so the collision resolved in the direction it should have
  been named in the first place.

## [0.1.0-alpha.8] — 2026-09-16

### Added

- **A full terminal client** (`operon-agents-tui`, `operon-pi-tui`, both private). The debugging
  TUI was ~1.6k lines with an approval dialog and a status line; it is now a real client, ported
  from Kimi Code CLI (MIT) whose interface is built on the same `@earendil-works/pi-tui` baseline
  ours was. The rendering layer is vendored as `operon-pi-tui`; everything that touches the engine
  was rewritten against our types. What it gained: a multi-line editor with bracketed paste,
  `@` file and `/` command completion, input history, an external-editor key, inline image paste,
  and a `!` shell mode that runs on the session's own machine; markdown, LaTeX, syntax-highlighted
  code and diffs; per-tool result renderers; a queue that steers into the running turn; a
  two-line status line with the context gauge, git badge and a custom `status_line` command;
  dialogs for approvals (with a full-screen diff preview), questions, the model, thinking level,
  permission mode, theme, editor, sessions, tasks and plugins; `/status`, `/usage`, `/context`,
  `/mcp`, `/plugins`, `/goal`, `/init`, `/fork`, `/title`, `/export-md`, `/copy` and `/continue`;
  the todo and background-task panels; a theme system with custom JSON themes; terminal
  notifications, progress and title. A resumed session is rebuilt from its journal
  (`session.getRecords`) through the same hooks that render a live turn. Preferences live in
  `~/.operon/tui.toml`.
- **Host-configured model endpoints** (`operon-agents`). `<homeDir>/providers.toml` declares
  endpoints the built-in catalog does not know — a local server, a gateway, a proxy — as a URL plus
  how to authenticate, and their model lists are fetched from the endpoint
  (`GET {base_url}/models`) rather than declared, because only it knows what it serves.
  `createLocalHarness` reads the file, so every local host sees the same providers; pass
  `modelRuntime` to share one registry between the model a host resolves and the models its
  sessions can switch to, or `loadConfiguredProviders: false` to ignore the file. The pieces are
  public as `createModelRuntimeFromConfig`, `loadProviderConfigs` and `providerFromConfig`, and
  `operon-agents-core` now re-exports the engine's provider-construction surface (`createProvider`,
  `envApiKeyAuth`, `lazyApi`) so a host can build one by hand. An unreachable endpoint warns and
  does not fail startup.
- **`HarnessSession`: `machine`, `listCommands`, `getTodos`** and **`Harness.renameSession`**
  (`operon-agents`). `machine` is where the session's tools run, so a host can run a command in the
  same place the agent does; `listCommands` is the session's own command set (engine plus
  extensions) for a palette; `getTodos` reads the todo list a UI panel shows. `renameSession` sets
  a session's title, which `SessionRepository.rename` carries to every backing (memory, disk,
  Postgres, Redis).
- **Richer tool `display` payloads** (`operon-agents-core`). Beyond a title, the built-in tools now
  state what an approval panel has to draw: `Bash` its `command`, `Edit` its `path` plus
  `before`/`after`, `Write` its `path` and `content`, `Read` its `path`, `Glob`/`Grep` their
  `pattern` and `path`, `FetchURL` its `url`, `WebSearch` its `query`. A client renders a diff or a
  command block from the display instead of re-parsing raw arguments.

- **Code Mode** (`operon-code-mode`, new package; `operon-agents-core`). The model writes a
  TypeScript program that calls its tools, and one `RunCode` call does what would otherwise take
  a model round-trip per tool call — read N files and grep each, branch on a result, aggregate.
  The program runs in QuickJS compiled to WebAssembly, in-process: it can reach nothing but
  `tools.*` (no filesystem, network, `require` or `process` exist on that side), and every
  `tools.X(args)` is a nested call the engine runs through its own pipeline, so permissions,
  hooks and the `Machine` apply exactly as for a direct call — including when Bash lives in
  E2B or under os-sandbox. `createHarness({ extensions: [codeMode()] })`; `mode: "only"` shrinks
  the direct tool surface to a keep-set. The engine gained one entry for it:
  `ToolRunContext.dispatch` (a `NestedToolDispatcher`) lets a running tool call other tools as
  nested calls, whose `tool.call.started` / `tool.result` events carry `parentToolCallId`. A
  nested call that needs an approval nobody can give pauses the run: RunCode journals the calls
  already made and suspends with the request (`request.kind: "approval"`); on resume the program
  re-runs with those calls replayed, the asking call dispatched with the answer, and the rest live
  — from another process too. A tool that suspends for input fails inside a program with a message
  telling the model to call it directly. For this, `NestedToolDispatcher.call` reports an
  unobtainable approval as `interrupt` and accepts the answer as `options.approval`. A long
  program can run detached (`run_in_background`, or `session.detachTool` while it runs) as a
  `code` background task whose log file `BackgroundOutput` reads; attached, its `console.log`
  lines stream as `tool.progress`. The TUI folds a program's nested calls under its card and the
  codex chat UI shows them as progress on its item. `pnpm --filter operon-code-mode evals`
  measures model calls, tokens, adoption and correctness with and without the extension.
- **Managed API: `sessions.update`** (`operon-managed-agents`). `PATCH /v1/sessions/{id}` renames
  a session; the new `sessions.update` authorization action guards it.

### Changed

- **Skill activation returns `steerId` instead of `turnId`.** Match it to
  `steer.queued.steerId` and `message.appended.origin.steerId` to track the queued skill
  message. The removed field contained a synthetic wake ID, not an actual turn ID.

- **Edit applies through a changed file when the match is still unambiguous** (`operon-agents-core`).
  An edit to a file that changed on disk after its Read — a formatter run through Bash, a codegen
  step, the user in an editor — was refused outright, costing a full re-read even when the change
  was nowhere near the edited text. When `old_string` still matches exactly once in the file as it
  is now, the edit applies and the result says the file holds changes the model has not seen.
  A match that vanished or stopped being unique still asks for a Read, and so does every
  `replace_all`, which would rewrite occurrences the model never saw. Unlike Claude Code this is
  not tied to the path's permission rule: what the approver is shown is `old_string`/`new_string`
  either way. The write's compare-and-swap now expects the version and text Edit itself just
  read rather than the ledger's older record, which also closes the window between the check and
  the write, and the file is read once per edit instead of twice.

- **The file freshness ledger keeps a digest, not the file** (`operon-agents-core`, breaking). A
  full read used to retain the whole text (up to 10 MB per file) in an unbounded map, so a long
  session held every file it had ever read. A record now keeps a SHA-256 of the normalized text,
  and the ledger is an LRU capped at `LEDGER_MAX_ENTRIES` (5000); a file that falls out reads as
  not read yet, which asks for a Read rather than waving an edit through. Freshness is still
  mtime-first — the digest only replaces the text in the content review that runs when the mtime
  moved or the backend has none. API: `FileReadRecord.content` → `contentHash`;
  `recordRead` takes a `RecordReadInput` whose `content` is hashed on the way in;
  `WriteTextIfUnchangedOptions.expectedContent` → `expectedContentHash`, computed with
  `hashFileContent` (`operon-agents-core/internal`); `CONTENT_RETENTION_MAX_BYTES` is gone.

- **The TUI's `/model` picker offers configured providers only.** It listed the engine's whole
  registry — over a thousand models across every provider it can speak to — which is a catalog, not
  a choice. It now asks the engine which providers actually have credentials on this machine
  (`Models.getAvailable()`): 16 models with one `ANTHROPIC_API_KEY`, 54 with two keys, instead of
  1220. The model the session was started with is always offered even when no registry knows it, so
  a custom endpoint stays selectable; `/model <provider/model>` still switches to anything the
  engine can name; and a machine with nothing configured falls back to the full list rather than an
  empty one.

- **A provider failure is no longer silent in the TUI.** A run that fails before reaching the model
  (no credentials for the provider just switched to, a rejected key, a rate limit) arrives as an
  assistant message with `stopReason: "error"` and the reason on `errorMessage` — there is no
  `error` event and `turn.ended` carries no text. The client read only user messages, so the turn
  stopped with nothing said. It now surfaces that message, and a failed turn always reports
  something even when nothing upstream supplied a reason.

- **`HarnessSession.activateSkill` keeps both call forms.** It forwarded
  `Parameters<Session["activateSkill"]>`, which collapses to the last overload, so
  `activateSkill(name, args)` did not typecheck through the harness even though it worked. It now
  declares both overloads. `ActivateSkillRequest`, `SkillActivationResult` and
  `SkillActivationTrigger` are exported.

- **Third-party input is validated by schema, and a rejection names the field**
  (`operon-managed-agents`, `operon-agents`, `operon-agents-core`). Four places read input
  written by someone else and checked it by hand, field by field: the managed API's request
  bodies (`session-service.ts`), the app-server's JSON-RPC params (which were cast, not checked),
  plugin manifests and marketplace indexes, and extension `manifest.json`. Each now parses with a
  zod schema pinned to its wire type, so a malformed request or file is refused with a message
  like `metadata.build: metadata values must be strings, numbers, booleans or null` instead of
  being silently dropped or blowing up later. Behaviour is otherwise unchanged: a plugin
  manifest still loads with its valid fields when an optional one is malformed (now with a
  warning naming it), a bare `ApprovalResponse` is still accepted as a resume answer, and
  unknown manifest fields still pass through. `zod` moves from a dev to a runtime dependency of
  `operon-managed-agents`.
- **OTel span attributes are namespaced `operon_agents.*`** (`operon-agents-core`).
  `OTelTracingProcessor` named the framework's own attributes `agent_framework.*` — the
  project's previous name — and its default tracer `agent-framework`. They are now
  `operon_agents.*` (`operon_agents.span.type`, `operon_agents.turn.id`,
  `operon_agents.usage.cost_usd`, …) and `operon-agents`. The `gen_ai.*` semantic-convention
  attributes are unchanged. A collector query or dashboard filtering on the old prefix needs
  the new one.
- **One way into a session: every message is a steer, and every steer is journaled**
  (`operon-agents-core`, `operon-agents`, `operon-agents-peers`, `operon-managed-agents`).
  `deliver()` / `dispatchAccepted()` and the `inbox.received` record they wrote duplicated the
  SteerBus one concept over — a second identity (`deliveryId` beside `steerId`), a second receipt,
  a second event (`delivery.accepted` beside `steer.queued`), and a second copy of the bus's
  idle-wake decision — for one bit of difference: acceptance was written down before dispatch.
  The bus now does that for every producer. `SteerBus.steer()` hands the enqueue to the owning
  session, which journals it as the `steer.queued` lifecycle record before anything can consume
  it, and the receipt gained `journaled`, a promise that settles on durability — so a user's
  follow-up typed mid-turn is now as crash-safe as a managed API delivery was. `steerTo` returns
  the `SteerReceipt` (undefined when refused) and takes `{ id }` to name the steer, which is what
  `operon-agents-peers` now does with its message id; `steer()` / `followUp()` return the receipt
  too. New: `SteerBus.requeue()` / `HarnessSession.requeue()` put a message whose record already
  exists back on a bus without journaling it again (what a managed worker does with what it finds
  in the log), `HarnessSession.whenIdle()`, and the pure `buildSteerMessage` /
  `steerQueuedRecord` / `steerMessageFromRecord` helpers so a writer without a session object
  produces the identical record. `SteerMessage` carries its `channel` and the persisted
  `PromptOrigin`. Removed: `deliver`, `dispatchAccepted`, `DeliveryOptions`, `DeliveryMode`,
  `AcceptedOrigin`, `DeliveryReceipt`, `InboxOrigin`, the `inbox.received` record, the
  `delivery.accepted` event, and `deliveryId` on every origin — `origin.steerId` is the one
  identity from enqueue to consumption. `<external-message>` names it `id="…"`. Logs written
  before this change still replay (the reducer never read `inbox.received`), but their
  unconsumed inputs are not requeued.
- **Managed API: `messages.create` returns the steer** (`operon-managed-agents`). The receipt is
  `{ steerId, sessionId, acceptedAt, channel }` (`MessageReceiptResource`; `deliveryId`, `status`
  and the `"turn"` channel are gone — a receipt never knew whether a turn had started). `mode` is
  `"steer"` (default) or `"follow_up"`; `"auto"` was the same thing as `"steer"`. Clients anchor
  on `origin.steerId`, as `run()` and the examples now do. The worker requeues what it reads
  from the log instead of re-dispatching it, and waits on the session going idle rather than on
  a per-input completion.

### Fixed

- **Resumed sessions accept messages while running and wake for input received during
  teardown.** A failed resume or another durable pause keeps messages queued until resumed;
  a service barrier continues to defer the wake until released.

- **Tracing: a run that pauses is exported** (`operon-agents-core`). A durable pause
  (`turn.paused` — an approval, an `AskUserQuestion`) stops a run without an `agent.ended`, and
  the continuation starts as a new run; `eventSinkTracingBridge` kept the paused run's agent,
  turn and tool spans open and its trace live, so none of them ever reached an exporter and the
  processor held them until shutdown. The bridge now ends them at the pause: the turn with
  reason `paused`, the suspended tool calls marked `paused` (not failed), the agent span closed
  and the trace ended; the resumed run is the next trace of the same session.

- **A headless session's `AskUserQuestion` now pauses durably instead of being dismissed**
  (`operon-agents`, `operon-agents-core`). `QuestionResponder` gained `isLiveQuestioner?()`, the
  question-side twin of `Responder.isLiveApprover`; the harness responder answers `false` while no
  question handler is set, and the tool then suspends (`turn.paused` with the questions on the
  pending list, answered through `resume`) rather than reporting "User dismissed the question".
  Before, a managed session -- nobody attached, driven over the API -- could never ask: the
  harness always supplied a responder, so the tool's headless path was unreachable. A live client
  that registered a question handler is unchanged; one that registered none but set an approval
  handler now pauses on a question too.

### Added

- `examples/linear-github`: an engineer delegated Linear issues that asks in the issue thread,
  opens a pull request, and continues from `@mention`s in PR review comments -- Chat SDK's Linear
  and GitHub adapters bridged to `operon-managed-agents`. Sessions run in E2B sandboxes when
  `E2B_API_KEY` is set (one per session, reconnected on open, paused on close), in host
  directories otherwise; the faux-model end-to-end test runs in both modes. The issue names the
  repository: a session's environment id is `owner/name`, from the issue's label in Linear's
  `repo` label group (`GITHUB_REPO` when it has none), and one server works every repository
  its GitHub App is installed on.

## [0.1.0-alpha.7] — 2026-09-08

### Changed

- **Deferred tool loading is on by default and keeps the cached prompt prefix stable while the
  MCP catalog changes** (`operon-agents-core`). Capability/MCP tools are offered through
  `SearchTool` on every model that supports native deferred tools (`deferTools: false` opts
  out); the tool's description no longer lists the catalog, and the tool is present from the
  first request even before any server connects. A server connecting, disconnecting, reconnecting
  or changing a tool's definition mid-conversation is announced in a system reminder appended at
  the tail of the history (journaled with a `tool_catalog_delta` origin) instead of rewriting the
  request's tool definitions; a definition already loaded stays declared for the tool references
  in history after its server leaves (wire-only, not executable) and a changed definition arrives
  under a versioned name. On Anthropic, a placeholder `defer_loading` tool keeps the API's
  deferred-tool mode on before the first search, so the first connection does not flip the prompt.
  Full compaction drops the load points it removes (the model is re-told what to search) except
  for definitions the kept tail still calls, which ride on the compaction summary's origin
  (`loadedTools`, also in the `context.apply_compaction` record and `history.compacted` event);
  micro compaction keeps load points as is, and both survive durable replay. Calling a deferred tool that is not
  loaded now returns guidance to load it with `SearchTool` (with the input schema for reference)
  instead of `unknown tool`. The catalog is refreshed before every model request, so a server
  that connects during a turn is visible at the next step.

## [0.1.0-alpha.6] — 2026-09-05

### Fixed

- **Closing a session now waits for its runs to wind down** (`operon-agents`, `operon-agents-core`).
  `HarnessSession.close()` is a state machine (open → closing → closed): it stops accepting runs,
  aborts every accepted run — the one in flight *and* any queued behind the run lock — and waits
  for them to settle, up to 5 seconds, before detaching the projection and closing the core.
  The deadline bounds the wait for runs only; the flushes and disposes that follow keep their own
  deadlines, and a run that ignores its abort is logged and left behind, not stopped. A tool's
  `finally` or a run's last journal write no longer races the capability disposers. Every
  `close()` call — `HarnessSession`, core `Session` and `Scope` alike — returns the same promise,
  so a second caller waits for the teardown instead of returning while it is still running.
- `Scope.close()` no longer lets a parent skip a child whose close is still in flight (which
  disposed the parent's entries under the child's disposers), and once closing it stops
  materializing lazy defaults: a disposer touching a never-instantiated service gets "missing"
  instead of creating an orphan the teardown never disposes. New `scope.state`.
- `cancel()` aborted only the last-begun run: with a second `prompt()` queued behind the run lock
  that was the queued one, and the running one carried on. It now aborts all of them, and a run
  cancelled while queued bails on acquiring the lock — before reconcile, context replay or
  `agent.started`. `resume()` and `promptStream()` gained the closed check `prompt()` had; a
  caller parked at the reshape barrier's gate fails with the closed error when the session
  closes instead of hanging on a gate nobody will release.
- **Opening a session is a transaction** (`operon-agents`). A failure anywhere after the workspace
  is acquired — log read, `session` hook, `Session.open`, agent build — tears down what was built
  (projection, session scope, workspace hold; every step attempted, cleanup failures logged, the
  original error rethrown). A half-open leftover used to keep a workspace alive after its last real
  session closed. `resumeSession` for one id now shares a single in-flight open (reconcile and
  failure cleanup included) instead of building two instances of which only one was registered,
  waits for a closing instance rather than opening a twin beside it, and a close unregisters only
  its own instance. `closeSession` / `harness.close()` wait for in-flight opens first.
- `prompt()` / `resume()` register their run synchronously again when no barrier gate is held, so
  a `cancel()` or `close()` on the very next line finds it (an unconditional await had opened a
  gap in which the run was invisible and went on to call the model). `createSession` and
  `forkSession` register their in-flight open like `resumeSession` does, so a resume for an id
  being created joins that open instead of building a second instance over the same store.
- `promptStream()` now schedules the idle wake on settling, like `prompt()`: input queued as the
  run ended (a background notification at `agent.ended`) starts its follow-up turn instead of
  sitting queued until the next prompt.
- `Runner.runStream` subscribes to the session's events only once it holds the run lock
  (`operon-agents-core`): a stream queued behind another run no longer replays that run's prompt
  and answer before its own.
- Scopes the harness tears down itself — a workspace whose last session left, a failed open's
  session scope, the harness scope on `harness.close()` — now dispose each service under a 5s
  deadline and log the stragglers, like the core session already did; one hung MCP shutdown no
  longer hangs `session.close()` / `harness.close()`. `harness.close()` returns the same promise
  on every call and refuses new `createSession` / `resumeSession` / `forkSession` while closing.
- `Runner` closes the session scope it created when the `session` hook or `Session.open` fails
  (`operon-agents-core`); it used to stay attached to the runner's scope with whatever the hook
  had registered.
- The workspace skill scan follows the harness default machine (`T.MachineFactory`) with the same
  precedence `Session.open` resolves; it used to fall back to the host's disk, so a harness whose
  sessions execute remotely handed the model the local catalog.

## [0.1.0-alpha.5] — 2026-09-05

### Added

- **Tracing carries the conversation, not just its shape** (`operon-agents-core`). A processor
  (or the bridge) can opt into a content mode — `"delta"` or `"full"` — and every span then holds
  what a debugger needs to replay a run: the system prompt, tool list and model params as the
  model received them (new live-only `model.request` event, emitted after every hook), the
  request messages (`delta` = what the model had not yet answered, `full` = the whole context),
  the model's output parts, tool call arguments and results, user prompts as instant `message`
  spans, and retries / resets as span events. Turn spans record how they ended, tool spans carry
  the tool's own error text, generation usage now includes cache and cost. The root span of a run
  is named after its first user prompt. `OTelTracingProcessor` maps content to the GenAI semantic
  conventions (`gen_ai.system_instructions`, `gen_ai.input.messages`, `gen_ai.output.messages`,
  `gen_ai.tool.call.arguments` / `.result`) as JSON, capped by `contentMaxChars` (32 000), images
  reduced to their size, with opt-in `redact`. Default stays `"none"`: existing processors see the
  same metadata-only spans as before.
- A trace now waits for a background sub-agent that outlives its run (`agent.ended` of the root
  while a nested agent is still running) instead of dropping the agent's later spans.
- **Product telemetry as an opt-in capability** (`operon-agents-core`, `operon-agents`). A typed
  event registry (`FRAMEWORK_TELEMETRY_EVENTS`: session / turn / tool / sub-agent / compaction /
  guardrail / skill / steer / error counts) where every property carries a description and an
  extra or missing property at a `track()` call site is a compile error; a `TelemetryService`
  with environmental context (`withContext`) and product registries (`withRegistry`); a built-in
  projection from the session's `AgentEvent` stream, subscribed by the core `Session` when
  `HarnessOptions.telemetry` (or `T.Telemetry`) is set; outbound redaction (secrets, emails, URLs,
  absolute paths); and `PostHogAppender`, which either owns a `posthog-node` client
  (`{ apiKey, host, getDistinctId }`) or wraps a product's own sink (`{ client }`). Without an
  appender nothing is sent; the framework never mints an identity and never picks an endpoint.
  New subpath `operon-agents/telemetry`.

### Changed

- `BackgroundOutput` with `block=true` now returns as soon as the turn is cancelled instead of
  holding a waiter past it, and refuses to block on a task that is waiting for the user (a pending
  question) — the tool text tells the model to end the turn and rely on the completion notice.

## [0.1.0-alpha.4] — 2026-09-04

The composition story finished: everything with a lifetime now lives in a scope, and there are
three of them — harness, workspace, session. Extensions get the same three tiers, which is what
lets a per-workspace extension (peers) exist at all. Breaking for hosts that compose a harness
by hand and for extension authors.

### Changed

- **BREAKING — one `Scope` tree replaces hand-wired assembly** (`operon-agents-core`,
  `operon-agents`). Every object with a lifetime is registered in a `Scope` under a typed,
  tier-declaring token (`T.Machine`, `T.Goal`, `T.McpServers`, …). Lookups walk up the chain, a
  child registration overrides its parent's, `provide` is a default a prior `register` beats, and
  `close()` tears children down first and entries in reverse — one teardown path for capabilities,
  session infrastructure, workspace resources and extension services. `createHarness` takes three
  composition hooks — `harness` / `workspace` / `session` — in place of `machine`, `repository`,
  `logger`, `modelRuntime`, `capabilities` and `maxContextTokens`; `harness.scope` is public. A
  capability declares `provides: Provision[]` (`{ token, create(ctx), dispose }`) instead of
  `service` + `openSession` / `closeSession`, and `Session.open(scope, …)` replaces the
  string-keyed service map, its eleven getters and `CapabilityMissingError` with
  `session.get(T.X)` / `require(T.X)`. Hosts that passed `capabilities` move to `session`, which
  is handed the session's scope and returns the same capability list.
- **BREAKING — the workspace tier: one scope per working directory** (`operon-agents`). Sessions
  sharing a key (`dir::<workDir>` by default, `private::<id>` for an isolated one, or an explicit
  `createSession({ workspaceKey })`) share a scope that is ref-counted and closed with its last
  session. The local preset puts the things that were per-session and shouldn't be there: MCP
  connections, the skill scan, and the MCP OAuth credential store — one set per directory instead
  of one per conversation. An explicit `workspaceKey` is persisted with the session, so resume and
  fork land back in the same workspace (resuming with a NEW key is a generation change, never an
  in-place replace); derived keys are not persisted.
- **BREAKING — scope tiers are a compile error, not just a runtime one** (`operon-agents-core`).
  `Token<T, K>` carries its tier as a literal type and `Scope<K>` its own, so `register` /
  `provide` / `replace` / `unregister` only accept a token declared for that tier, and
  `child<C extends Below<K>>` narrows (harness → workspace | session, workspace → session).
  `ProvisionContext` / `RunContext` carry `Scope<"session">`; `McpServersHandle.connect` takes an
  `McpConnectContext` (`{ scope, sessionId }`) rather than a `ProvisionContext`, because a
  workspace connects its servers before any session exists.
- **BREAKING — an extension's halves are named for the tier they run at, and there is a new
  `workspace` half** (`operon-agents`). `create` → `harness`, `setup` → `session`, and
  `ExtensionSetupContext` → `ExtensionSessionContext` (the session-tier EVENT context that used
  to hold that name is now `ExtensionSessionEventContext`). The new `workspace(host)` half runs
  once per workspace key — when the first session opens under it, or immediately in every open
  workspace when the definition is loaded — and its result is registered under the extension's
  `id` in THAT workspace's scope, so each working directory gets its own instance, disposed with
  the last session under it. A definition carries at most one shared half, `harness` or
  `workspace` (there is no `tier` option — the tier is the name of the half), so `ctx.shared` and
  the extension's service live at exactly one tier and the session half need not know which.
  `ExtensionWorkspaceContext` gives the half the workspace's `key` / `workDir`, a `createSession`
  that defaults INTO this workspace, its `uses` handles resolved from it, and a per-workspace
  `dataDir` (`<extension data>/workspaces/<key>`). A reload re-runs the half in every open
  workspace.
- **BREAKING — `harness.services.handle` refuses a workspace-tier name** (`operon-agents`). The
  by-name registry now tracks which names a `workspace` half publishes (`declareWorkspace`), and
  those are reached with `harness.workspaceService<T>(name, { workDir } | { workspaceKey })` — a
  lazy handle that resolves on call and reports `missing` for a workspace that is not open —
  plus `harness.openWorkspaces()` to enumerate them. `has(name)` still answers for both tiers;
  `handle(name)` throws for a workspace-tier name instead of silently resolving nothing. A
  session's `uses` / `ctx.services` handles resolve from the session scope upward, so a consumer
  reaches either tier unchanged.
- **BREAKING — peers is a per-workspace network** (`operon-agents-peers`). `peers()` is now a
  `workspace` half: every working directory gets its own roster, mailbox and budget, and a
  teammate spawned by a lead is born in the lead's workspace. The budget therefore counts per
  workspace, not per process. `PeerOptions.repo` takes a factory given each workspace's host
  (the file form builds its repo in that workspace's `dataDir`); passing a repo INSTANCE still
  works and makes every workspace share one roster, which is now a deliberate choice rather than
  the only shape. Hosts reach a network with `harness.workspaceService(PEERS_SERVICE, { workDir })`.
- **Skills follow the workspace's execution machine, not the host's disk** (`operon-agents`).
  The `workspace` hook runs BEFORE the skill scan, so a host can register `T.WorkspaceMachineFactory`
  (or its own `T.SkillRegistry`) and have the catalog scanned through the machine whose Bash the
  model will actually use. A machine FACTORY (one machine per session) publishes no shared
  registry — each session scans through its own `T.Machine` — and a session opened with
  `createSession({ machine })` ignores the workspace's registry for the same reason.
- **MCP: `createSession({ mcpServers })` is honoured, layered over the workspace's**
  (`operon-agents-core`, `operon-agents`). The option was carried to the capability factory and
  then dropped: the default factory viewed the workspace's shared connections and ignored the
  session's own configs, so a host that gives each conversation its own server (a REPL kernel
  keyed by conversation id) silently got nothing. `mcpSessionCapability(configs?, options?)` now
  takes that overlay — its servers are built, connected and shut down with the session, while the
  workspace half is still only viewed — and `defaultCapabilities` takes `sessionMcpServers`, which
  the local preset fills from `SessionCapabilityContext.mcpServers`. A name the session reuses
  SHADOWS the workspace server of that name for this session (`list`, `listTools`, `reconnect` and
  the model's `mcp__<name>__<tool>` tools all resolve to the session's); the workspace connection
  underneath keeps running for every other session.
- **`SessionPort` hands out workflow journals, not the `WorkflowManager`**
  (`operon-agents-core`). The kernel's Workflow tool only ever called `newJournal`; the port now
  exposes `newWorkflowJournal(runId, parentToolCallId)` and the manager class stays behind
  `session.workflow`, off the kernel's interface.

## [0.1.0-alpha.3] — 2026-09-02

### Changed

- **Peers: teammate names are unique per team, not per roster** (`operon-agents-peers`). A
  teammate's roster id is now `<team label>/<name>` (`AgentRef.name` / `PeerCard.name` carry
  the short name), so two teams can each spawn a `dba`. `Hub send` and `Team send` resolve the
  short name (`Team send` takes `team` to disambiguate; a new `ambiguous` receipt reason refuses
  to guess), a member addresses its creator as `lead` (reserved as a teammate name) and is shown
  it under that name, and `PeerNetwork.disbandTeam(label)` takes a team off the roster.
  `buildMemberTool` takes the roster id plus the short name. Existing card stores keep working:
  members carded under a bare name resolve by exact id.
- **MCP: a host can list a server's tools** (`operon-agents-core`, `operon-agents`).
  `Session.listMcpTools(name)` (and `McpServersHandle.listTools`) returns what a connected
  server offers, so a host can SHOW its tools rather than only hand them to the model.
  Distinct from `toolProvider().listTools`, which namespaces names and substitutes an auth
  tool mid-OAuth; this returns the server's own list and degrades to empty for an unknown
  or disconnected server, the way `listMcpServers` does.
- **Extensions: `create` sees `host.services`** (`operon-agents`). The process half receives
  the handles of its `uses` services, the way `setup` does — a file-loaded bundle can take its
  configuration from a host-registered service instead of baking it in.
- **Managed API: a delivery is the caller's own words unless it says otherwise**
  (`operon-managed-agents`, `operon-agents`, `operon-agents-core`). `messages.create` journaled
  every input as an `external` origin, so the model saw even a chat window's messages inside an
  `<external-message>` envelope stamped "NOT a message from the user" — while the same caller
  held `sessions.resume`, the real approval channel. The party holding a session's credential is
  its user, the way app-server's stdio is; the default is now `origin: "user"`, rendered bare.
  Relayed words (a peer, a webhook) declare `origin: "external"`, which `source`, `actor` and
  `metadata` now require. The `authorize` hook receives `origin` on `messages.create`, so a
  credential that only relays can be held to it. Existing callers change behaviour: their inputs
  lose the envelope. Types: `UserPromptOrigin.deliveryId`, `InboxOrigin`, `AcceptedOrigin` added;
  `delivery.accepted.source` is now optional (absent for a user delivery).

## [0.1.0-alpha.2] — 2026-08-25

### Fixed

- **MCP: `tools/call` no longer fails JSON-RPC validation on a real server**
  (`operon-agents-core`). The SDK transport sent `arguments: null` and `_meta: null`, but both
  fields are `.optional()` — not nullable — in the MCP schemas, so a server that actually parses
  the wire message rejected every tool call with `-32700 Parse error: Invalid JSON-RPC message`
  before the tool ran. Both keys are now omitted when there is nothing to send. A mock transport
  cannot catch this, so the regression test (`e2e-mcp-http-calltool`) runs against a real
  streamable-HTTP MCP server.

- **Auto-approval: a tripped circuit breaker recovers on its own**
  (`operon-agents-core`). Once the judge model had failed `maxConsecutiveErrors` times running,
  the breaker stayed open forever: the only line that cleared it lived past the short-circuit it
  had installed. A transient provider outage therefore demoted `auto` to `manual` for the rest of
  the process, with a restart the only way out. The breaker now half-opens — after a backoff, one
  probe call is let through; a success clears it, a failure re-trips it with twice the delay, up
  to a cap — so an outage costs one call per backoff window instead of one per tool call. Tunable
  via the new `breakerProbeDelayMs` (default 30s) and `breakerMaxProbeDelayMs` (default 5min)
  options on `LlmAutoApprover`.

## 0.1.0-alpha.1 — 2026-08-24

First public release from the open-source repository, with the CI and publish workflows
(trusted publishing via OIDC, release tagging) in place.

## 0.1.0-alpha.0 — 2026-08-24

Initial npm placeholder release.

[0.1.0-alpha.5]: https://github.com/nickqiaoo/operon-agents/releases/tag/v0.1.0-alpha.5
[0.1.0-alpha.4]: https://github.com/nickqiaoo/operon-agents/releases/tag/v0.1.0-alpha.4
[0.1.0-alpha.3]: https://github.com/nickqiaoo/operon-agents/releases/tag/v0.1.0-alpha.3
[0.1.0-alpha.2]: https://github.com/nickqiaoo/operon-agents/releases/tag/v0.1.0-alpha.2
