# operon-managed-agents

Managed HTTP/SSE server and TypeScript client for `operon-agents`, with an API shaped after
Claude Managed Agents. One package contains three public surfaces:

- `operon-managed-agents/protocol` — wire/resource types and SSE codec
- `operon-managed-agents/server` — session service, worker, work table and HTTP server
- `operon-managed-agents/client` — typed client SDK

## Quick start

`createManagedServer` runs the API and a worker in one process over one set of stores.

```ts
import { createServerHarness } from "operon-agents";
import {
  createManagedServer, MemoryManagedSessionStore, MemorySessionWork, StaticEnvironmentRegistry,
} from "operon-managed-agents/server";

const harness = await createServerHarness({ config: { defaults: { model } } });
const managed = createManagedServer({
  harness,
  metadataStore: new MemoryManagedSessionStore(),
  work: new MemorySessionWork(),
  environments: new StaticEnvironmentRegistry({ workspace: { workDir: "/work", environment } }),
  authorize: async (request) => ({ userId: (await authenticate(request)).accountId }),
});
await managed.listen(8088);
// On shutdown: await managed.close() stops requests, the worker and the harness, in that order.
```

It takes the options of `SessionWorker`, `SessionService` and `createManagedHttpServer`. To scale
the API and the workers apart, build those three yourself on their own nodes. Across nodes,
replace the in-memory stores ([Storage](#storage)) and pass a `RedisEventBroadcaster`.

## The API

| Route | Client |
| --- | --- |
| `POST /v1/sessions` | `sessions.create({ agent, environment_id, title?, metadata?, initial_events? })` |
| `GET /v1/sessions` | `sessions.list({ limit?, page?, order? })` |
| `GET /v1/sessions/{id}` | `sessions.retrieve(id)` |
| `POST /v1/sessions/{id}` | `sessions.update(id, { title?, metadata? })` |
| `POST /v1/sessions/{id}/archive` | `sessions.archive(id)` |
| `DELETE /v1/sessions/{id}` | `sessions.delete(id)` |
| `POST /v1/sessions/{id}/events` | `sessions.events.send(id, { events })` |
| `GET /v1/sessions/{id}/events` | `sessions.events.list(id, { limit?, page?, order? })` |
| `GET /v1/sessions/{id}/events/stream` | `sessions.events.stream(id, { event_deltas? })` |

Managed assigns the session ID. Supplying `id` on creation returns HTTP 400. Use the returned
`session.id` for every later call. Applications can keep their own identifiers in `metadata`.
A list cursor encodes creation time, session ID and sort order. Pass `next_page` back as
`page` with the same order. Deleting the last row of a page does not invalidate its cursor.

Work enters a session as **user events** — `user.message`, `user.interrupt`,
`user.tool_confirmation`, `user.custom_tool_result` — and everything the agent does comes back
as **session events**: `agent.message`, `agent.tool_use`, `agent.custom_tool_use`,
`agent.tool_result`, `span.model_request_start` / `span.model_request_end` (one pair per model
request, the end carrying `model_usage` and `is_error`), `session.status_running`,
`session.status_idle` (with a `stop_reason` of
`end_turn` or `requires_action`), `session.status_rescheduled` and `session.error`. Every
event has an `id` and a `processed_at`: a sent event comes back with `processed_at: null` and
shows a timestamp once a worker has dealt with it. Errors are Anthropic-shaped:
`{ type: "error", error: { type, message } }`.

```ts
const session = await client.sessions.create({ agent: "default", environment_id: "workspace" });

// Subscribe before sending to receive the first live event.
const controller = new AbortController();
const stream = await client.sessions.events.stream(session.id, { signal: controller.signal });
try {
  await client.sessions.events.send(session.id, {
    events: [{ type: "user.message", content: [{ type: "text", text: "inspect this repository" }] }],
  });
  for await (const event of stream) {
    console.log(event.type);
    if (event.type === "session.status_idle") break;
  }
} finally {
  controller.abort(); // Also close the stream if send fails.
}
```

For a retryable first message, create an idle session and save its server-generated ID.
Send the message separately using a stable [idempotency key](#retrying-a-delivery).
If the response is lost, retry only the send on that session. The `initial_events`
shortcut writes the session and queues the messages in separate steps. Retrying
creation can create a second session and run the prompt twice.

Creating a session without `initial_events` starts nothing and provisions nothing.
Both `user.message` and `external.message` take an optional `mode`. The default `steer`
reaches the next step after the current tools finish. A `follow_up` stays in the inbox
until the current turn ends. The worker filters before paging, so a backlog of follow-ups
cannot delay a steer. On idle, one page of up to 64 messages enters a turn together.
Each retains its own ID and each single user send retains its own result cursor.
A worker taking over an unfinished delivery resumes it before follow-ups. In-flight
work that cannot safely continue ends with `worker_lost`.

Both modes wait while the agent needs an answer or a foreground child. A
`requires_action` idle names the blocking `agent.tool_use` events in `stop_reason.event_ids`;
answer each with `{ type: "user.tool_confirmation", tool_use_id, result: "allow" | "deny" }`,
or an `agent.custom_tool_use` with `{ type: "user.custom_tool_result", custom_tool_use_id,
content }`; when the paused call asked questions (`AskUserQuestion`), the text answers each of
them as a freeform answer.
For parallel approvals, return one reply per pending call from `onInterrupt`. The SDK
invokes the handler once per pause and sends the replies in order, up to 50 per request.
The worker reads at most 64 controls per page, keeps the latest valid reply per pending
call and waits for every answer. Accepted partial replies survive a worker change.
`user.interrupt` stops the turn and discards unread user messages and ordinary external events.
Unread peer messages, delegations, reports and background results remain pending with their
original IDs. The stop persists across leases. Background work can finish quietly. Child
questions, approvals and replies still travel through the session without a model call.
A new user message, delegation, peer message, waking report or outside event resumes delivery.
A retry of an accepted input never clears the stop.

`sessions.events.stream()` carries only what is emitted after it opens. On a dropped connection
the client reconnects by itself, fills the gap from `sessions.events.list()` and skips what it
already delivered. Pass `reconnect: false` to see drops yourself. A loop break or an explicit
iterator `return()` releases the subscription. Pass a `signal` to cancel while opening it.

### Live previews

By default `agent.message` arrives whole, once the model has finished it. To render text as it is
generated, opt in per connection with `event_deltas` (on the wire, `event_deltas[]=agent.message`,
repeated per type), as in Claude Managed Agents:

```ts
const stream = await client.sessions.events.stream(session.id, { event_deltas: ["agent.message"] });
const previews = new Map<string, string[]>();
for await (const event of stream) {
  if (event.type === "event_start") previews.set(event.event.id, []);
  else if (event.type === "event_delta") {
    const blocks = previews.get(event.event_id);
    if (blocks) blocks[event.delta.index] = (blocks[event.delta.index] ?? "") + event.delta.content.text;
  } else if (event.type === "agent.message") previews.delete(event.id); // authoritative; render this
  else if (event.type === "span.model_request_end" || event.type === "session.status_rescheduled") {
    previews.clear(); // still open = never delivered: drop or mark it
  }
}
```

`event_start` names the id the buffered `agent.message` will have, and every `event_delta`
carries it; concatenated per `delta.index`, the deltas are a prefix of that block's text. Order
on one connection is `session.status_running` → `span.model_request_start` → `event_start` →
`event_delta`* → `agent.message` → `span.model_request_end`. Previews are best effort and live only: never in `events.list()`, never
replayed on reconnect, not delivered for a message already in progress when the connection
opened, and shed (the rest of that message's deltas) when a connection falls too far behind.
A preview can outlive its message: the message is persisted only once the model has finished
it, so a request that fails, is retried or is cut short after streaming leaves a preview that is
never reconciled. Its `span.model_request_end` still arrives, with `is_error: true`, after any
message the request did produce — so a preview still open at the end of its request is over.
If the worker itself goes away mid-request, no end comes; `session.status_rescheduled` says the
next worker starts the request over. Only `agent.message` and `agent.thinking` are accepted,
at most 100 values, otherwise the stream answers 400; `agent.thinking` yields nothing, since
sessions do not emit it. Previews reach other processes only through a cross-process
broadcaster (`RedisEventBroadcaster`).

### Waiting for a result

`run(client, sessionId, text)` sends one message and waits for its turn to finish.
For `requires_action`, provide `onInterrupt({ sessionId, pending, signal })` or
handle `RunInterruptedError`. The callback can pass `signal` to its own requests.
If `timeoutMs` expires or the caller aborts, `run()` stops waiting even if the callback
ignores the signal. It discards late replies and leaves the server-side approval pending.
Send `user.interrupt` explicitly to cancel the server-side turn.

For a consumed message, the `end_turn` event carries the final `stop_reason.outcome`.

| Outcome | `run()` |
| --- | --- |
| `completed` | Returns the result and any output |
| `failed` | Throws `RunExecutionError` with the server's `error.type` and `error.message` |
| `cancelled` | Throws `RunCancelledError` with `phase === "execution"` |

These errors carry `sessionId` and `inputId`. A `session.error` can also describe a
temporary failure that the worker retries. Older workers and stored events may omit
`outcome`. In that case the client preserves the earlier behavior and returns a result.

Sending one `user.message` returns an opaque `result_page`.
Call `events.list(id, { page: result_page })` to follow that input. Its `disposition`
determines what the page contains.

| Disposition | Result page | `run()` |
| --- | --- | --- |
| `pending` | Empty | Waits |
| `consumed` | Input, then published events since consumption | Handles the first applicable idle |
| `discarded` | Input only | Throws `RunCancelledError` with `phase === "input"` |
| `failed` | Input only | Throws `RunInputFailedError` |

Both errors carry `sessionId` and `inputId`. Discarded and failed messages never enter
the conversation. A later turn cannot answer them or trigger their approval handlers.
Ordinary history stays in acceptance order. `run()` also reads result pages after a
reconnect or missed broadcast, without resending input.

Custom work stores must implement `settleInputs`, `processedInput`, and `settledOnly`
pagination. Record the first disposition and history position under the current lease
and preserve both on retry. Advance the published position with `lease.release()`
or through `lease.settleOutput()` for a resident worker.

### Retrying a delivery

Pass an idempotency key when an HTTP retry must not send the same events twice:

```ts
await client.sessions.events.send(session.id, { events }, { idempotencyKey: requestId });
```

Memory, PostgreSQL and MySQL store the batch digest and count with its first input.
The same key and events on that session return the original event IDs and result cursor
without waking the session again. Reusing the key for different events returns HTTP 409.
Deduplication lasts as long as the stored history. The memory store loses it on restart.
Custom stores enforce the same contract in `SessionWork.append`. Store the first entry's
`delivery` digest and count atomically with the batch and wake. On a duplicate ID,
compare the stored receipt with `checkDelivery`. A successful retry leaves the wake
and original input outcomes unchanged. See [the shared store tests](test/input-contract.ts).

### Authorizing requests

The HTTP server requires `authorize`. Return a verified `userId` on each request, including
SSE. The server then uses `service.asUser(userId)` for every operation. A foreign id
returns 404. Returning `true` or `undefined` keeps the service's existing scope, which can
be unbound. Reserve that path for trusted callers or an already scoped service.
Use a stable ID supplied by the host. The framework compares IDs only for equality.
Pass a team ID to isolate sessions by team. Sessions without a `userId` are hidden
from all user-scoped views.

```ts
const service = new SessionService({ work, metadataStore, broadcaster });
const http = createManagedHttpServer({
  service,
  authorize: async request => ({ userId: (await authenticate(request)).accountId }),
});
```

`SessionService({ validateCreate })` refuses an unknown agent or environment id before a
session is recorded.

## How work reaches a worker

The API and workers share a `ManagedSessionStore` and a `SessionWork` backend. The first
records session and user IDs. The second holds the managed event log and the worker lease.
Only workers open the underlying Harness sessions.

- **Accepting** an event persists it and wakes its session in one commit, before the response.
- **Idle workers claim.** `await worker.start()` checks the deployment, then starts claiming woken sessions and expired leases with
  `FOR UPDATE SKIP LOCKED`. Each new holder gets a higher fencing token. PostgreSQL claims in
  one statement and MySQL uses a short transaction on a pinned connection. When a run frees a
  slot, that worker immediately checks for more work, including children and resumed parents.
- **Holders pull.** A worker holding a session polls its pending events every
  `inputPollIntervalMs` (500ms by default) while the agent runs, and hands them to the Harness
  through its public interface: `steerTo` for a message, `cancel` for an interrupt, `respond`
  for an answer. The first claim creates the runtime session; later ones reopen it.
- **Output** is translated to managed events on the worker, recorded in the history under the
  lease, and broadcast (`MemoryEventBroadcaster` in one process, `RedisEventBroadcaster` across
  nodes) for the SSE endpoint to forward.

A worker sets `processed_at` when it records a final input disposition. After a crash the next
worker matches pending message IDs against the transcript before delivering them. Managed
output and the position of the corresponding runtime record commit together. On takeover
the worker reads the missing suffix in pages and reconstructs committed answers, completed
tool calls and turn boundaries. Rebuilding that history does not invoke the model or run a tool.
Token previews are live only. External side effects that happened before a durable result
was saved still require idempotency in the integration.

For a drained session, releasing the lease also publishes the completed output to result
pages. The last live idle notification follows release. A worker that stays resident for
background work or another turn publishes the previous turn before continuing.
Archive and delete reject running or
rescheduling sessions. Both check for outstanding input and seal the queue under the lease.
A concurrent send either enters the durable queue first or receives a conflict. Archive keeps
the session visible as terminated. Delete immediately hides the session and its history from
the API. A worker marks the runtime session and its children deleted, and settles outstanding
tasks. Metadata, event history and task records remain in storage until the host explicitly
purges them. Repeating a delete for the same user is safe.

### Storage

For one process, use `MemoryManagedSessionStore` or `DiskManagedSessionStore` together with
`MemorySessionWork`. The disk store keeps the session catalog. An in-memory work backend loses
managed event history on restart.

The SQL backends use four tables. Run the DDL on an empty database before starting the API
or workers. Give each worker a unique `ownerId` that changes on restart. This identifies a
lease holder and is independent of the session’s `userId`.

| Table | Contents |
| --- | --- |
| `managed_sessions` | User ID, agent and version, environment, title, lifecycle timestamps, custom metadata |
| `managed_session_work` | Wake flag, lease, fence, execution state, projection cursor, published position, failure count, retry and refresh times |
| `managed_session_events` | Session, event ID, sequence, type, direction, input disposition, consumption position, request digest and size, timestamps and event body |
| `managed_tasks` | Parent, child, root, user ID, delegation, quota slots, deadline, delivery status and result |

Timestamps are epoch milliseconds. Custom metadata, event bodies, task routes and task results use JSON.
A scoped list reads an indexed page ordered by creation time and ID, then fetches execution
states for that page in one query. Status reads never scan event bodies.

| Execution state | Public status |
| --- | --- |
| `queued`, `waiting_child` | `running` |
| `running` | `running` with a live lease, otherwise `rescheduling` |
| `retry_wait` | `rescheduling` |
| `idle` | `running` during teardown, then `idle` |
| `waiting_input`, `failed` | `idle` |
| `terminated` | `terminated` |

Use `stop_reason.type === "requires_action"` on the idle event to identify pending human input.
A configuration error closes the rejected batch with `session.error`. Later messages can use a
corrected configuration.

**PostgreSQL** with a `pg` pool

```ts
import { managedSessionsDDL, sessionWorkTableDDL, PgManagedSessionStore, PgSessionWork } from "operon-managed-agents/server";

await pool.query(managedSessionsDDL());
await pool.query(sessionWorkTableDDL());
const metadataStore = new PgManagedSessionStore({ pool });
const work = new PgSessionWork({ pool, ownerId });
```

**MySQL 8.4** with a `mysql2/promise` pool

```ts
import { mysqlManagedSessionsDDL, mysqlSessionWorkDDL, MysqlManagedSessionStore, MysqlSessionWork } from "operon-managed-agents/server";

await pool.query(mysqlManagedSessionsDDL());
for (const sql of mysqlSessionWorkDDL()) await pool.query(sql);
const metadataStore = new MysqlManagedSessionStore({ pool });
const work = new MysqlSessionWork({ pool, ownerId });
```

Pass `metadataStore` and `work` to both `SessionService` and `SessionWorker`. Fresh schemas
already include these columns. For existing PostgreSQL or MySQL tables, pause sends and
drain workers before upgrading. Apply only the missing columns using your configured table
names. Deploy workers before enabling `mode` on the API. Older workers would deliver
follow-ups as steer. Omitted modes keep their original idempotency digest.

```sql
ALTER TABLE managed_session_work ADD COLUMN settled_through BIGINT NULL;
ALTER TABLE managed_session_work ADD COLUMN refresh_origin BIGINT NULL;
ALTER TABLE managed_session_work ADD COLUMN stopped BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE managed_session_work ADD COLUMN report_pending VARCHAR(128);
ALTER TABLE managed_session_work ADD COLUMN report_due BIGINT;
ALTER TABLE managed_tasks ADD COLUMN repair_at BIGINT NOT NULL DEFAULT 0;
ALTER TABLE managed_tasks ADD COLUMN title TEXT;
ALTER TABLE managed_tasks ADD COLUMN remaining_ms BIGINT;
ALTER TABLE managed_session_events ADD COLUMN processed_after BIGINT NULL;
ALTER TABLE managed_session_events ADD COLUMN input_disposition VARCHAR(12) NULL;
ALTER TABLE managed_session_events ADD COLUMN request_digest CHAR(64) NULL;
ALTER TABLE managed_session_events ADD COLUMN request_size SMALLINT NULL;
```

On PostgreSQL, add the report state and index.

```sql
ALTER TABLE managed_session_work ADD COLUMN report_state JSONB;
CREATE INDEX managed_session_work_reports_idx ON managed_session_work (report_due)
  WHERE report_due IS NOT NULL;
```

On MySQL, use the JSON column type.

```sql
ALTER TABLE managed_session_work ADD COLUMN report_state JSON;
CREATE INDEX idx_reports ON managed_session_work (report_due);
```

Both databases count unread peer messages directly. On PostgreSQL, concurrent
sends can see the same count and exceed the configured mailbox capacity.

For an existing task table, update its pending delivery index to cover
`(sent, repair_at, created_at)`. The default index name is
`managed_tasks_pending_idx` on PostgreSQL and `idx_pending` on MySQL.

To keep pre-upgrade result pages readable, initialize the published position for drained
sessions once while the workers are stopped.

```sql
UPDATE managed_session_work
SET settled_through = (
  SELECT MAX(e.sequence) FROM managed_session_events e
  WHERE e.session_id = managed_session_work.session_id
)
WHERE settled_through IS NULL AND lease_owner IS NULL AND failures = 0
  AND execution_state IN ('idle', 'waiting_input', 'waiting_child', 'failed', 'terminated');
```

Historical rows cannot recover a missing input disposition or an old cached idempotency
key. Resolve outstanding retries before the upgrade.

For integration tests, set `MANAGED_PG_URL` or `MANAGED_MYSQL_URL` to a disposable test database.

### Worker deployment

| Work backend | Default deployment | Harness session repository |
| --- | --- | --- |
| `MemorySessionWork` | `single-process` | Memory or disk on the same host |
| `PgSessionWork`, `MysqlSessionWork` | `distributed` | Shared PostgreSQL or Redis, or a custom fenced repository |

Use `deployment: "single-process"` with SQL only when one process owns the runtime store.
Deployment controls where a claim can run. The separate `profile` option controls tenant
isolation. A single-tenant fleet can still be distributed.

API replicas and distributed workers must share a managed session catalog, such as
`PgManagedSessionStore` or `MysqlManagedSessionStore`. Workers sharing a queue must also use
the same runtime database and namespace.
For example, use `new PgSessionRepository(pool)` from `operon-agents/advanced` with a PostgreSQL
pool or `new RedisSessionRepository(redis)` with a Redis client. MySQL can back the managed
tables while Redis stores the runtime transcript. Startup rejects local-only storage before
the first claim. If a worker cannot find a queued session's catalog entry or a previously
projected runtime, the input remains pending for a correctly configured worker.

Custom shared catalogs, work tables and runtime repositories declare `distributed: true`.
Runtime repositories must also check the user ID on open and
compare the supplied lease fence atomically on every runtime mutation. The built-in PostgreSQL
and Redis repositories advance that fence when the next worker opens the session. Custom work
backends must persist the execution state and projection cursor alongside the matching events,
implement registration and reject late writes to closed or removed queues.

### Worker isolation

Set the runtime repository once on the Harness through `infrastructure().sessionRepository`.
A worker uses the same Harness for user ID checks, transcript recovery and writes.
The default multi-tenant worker requires a `userId` on every session. It opens sessions under a
lease and checks that the durable session belongs to the same user as the managed record.
`createServerHarness` enables strict isolation and committed publication. The worker can use its
fileless default, or the environment registry can supply a sandbox per session. HTTP MCP
credentials come from a session binding. For a self-hosted single account the worker also
accepts `profile: "single-tenant"`.

```ts
const harness = await createServerHarness({
  config: { defaults: { model: "anthropic/claude-opus-4-8" } },
  infrastructure: () => ({ sessionRepository }),
});
```

What a host decides per tenant goes through the registries, which the worker asks on every open
and which are told whose session they resolve for: `resolve(ref, { sessionId, userId, metadata })`.
The agent registry returns `{ config, bindings }` — the session's configuration as data, and the
live objects it runs on — and the worker passes both on every open, the first included, so the
configuration is the host's to keep: change what the registry returns and the next open runs on it.
The service verifies `userId`. Treat client-supplied `metadata` as untrusted. The agent registry
can resolve per-user MCP credentials through a vault.

```ts
const agents: ManagedAgentRegistry = {
  resolve: (_ref, { userId }) => ({
    // The complete set of MCP servers this session sees.
    config: { mcp: { servers: { linear: { transport: "http", url: "https://mcp.linear.app/mcp" } } } },
    bindings: {
      mcpCredentials: {
        getCredentials: async ({ url }) => {
          const token = await vault.getToken(userId!, url); // the host's store, refresh, lock
          return token === undefined ? undefined : { headers: { Authorization: `Bearer ${token}` } };
        },
        invalidate: ({ url }) => vault.refresh(userId!, url), // Optional for providers that sign on demand.
      },
    },
  }),
};
```

The built-in HTTP transport asks on connect and reconnect. On HTTP 401 it calls `invalidate`
if provided, asks `getCredentials` again and retries the request once on the same MCP session.
Concurrent requests share the refresh. Use a stable `principal` when identifying an account.
The request fails if the replacement is missing or changes that identity. The worker keeps
credentials in memory, outside the session log and sandbox. See `docs/server-profile.md`.

### External events and background work

Use the user-scoped service from trusted application code after authenticating an
incoming notification. Resolve the user and session from your own routing data.
The external service only needs to know its own event ID.

```ts
const scoped = service.asUser(route.userId);
await scoped.deliverExternal(route.sessionId, {
  type: "external.message",
  source: "ci",
  event_id: build.id,
  text: JSON.stringify({ project: build.project, status: build.status }),
});
```

The worker delivers the message as untrusted extension input. The HTTP events
endpoint accepts only user input. Each external event is deduplicated by user,
session, type, source and event ID. Reuse the same ID when retrying delivery. A duplicate
delivery leaves an idle session asleep.

Run long-lived subscriptions in the application or an independent MCP gateway.
The server preset disables session-owned event streams and keeps ordinary MCP
calls attached. An independent gateway can connect over HTTP using the normal
MCP configuration.

A managed multi-tenant worker can release the lease when a native MCP task
has a durable remote ID, is working, and has saved its latest status. The built-in
work stores schedule another check. To keep the session active instead, set
`bindings.mcpRuntime.keepSessionAliveForTasks` to `true`. A webhook can ask
for a silent refresh before the scheduled check.

When a remote task asks for input and no live handler answers it, the worker publishes
an `agent.custom_tool_use` with the remote `taskId`, server, tool and pending form(s).
The corresponding `requires_action` names that event. The worker releases its slot.
Send a `user.custom_tool_result` with the event ID and a JSON text response such as
`{"action":"accept","content":{"confirm":true}}`. For multiple forms, key the
responses by request ID. A new worker can reattach and submit the response using
`tasks/update`. Child sessions follow remote calls in the foreground so their own
interruption and the parent's reply routing stay linked.

```ts
await scoped.deliverExternal(route.sessionId, {
  type: "external.wake",
  source: "jobs",
  event_id: notification.id,
});
```

A wake asks background tasks to check their current state. It adds no text to the
conversation and carries no task result. MCP tasks read their results via
`tasks/get`. A remote sandbox can support background Bash by declaring
`commands.durable` and providing durable output, exit markers and process
identity across disconnects. The host must reconnect the same sandbox on
subsequent opens. E2B advertises this capability.

### Delegating to an independent session

The host can bind a new thread to an existing destination belonging to the same user.
HTTP create and event bodies reject these host-only fields.

```ts
const sessions = service.asUser(userId);
const thread = await sessions.create(
  { agent: "coder", environment_id: "node", title: "Login" },
  { reportTo: mainId, operationId: threadRecordId },
);
const { messageId } = await sessions.delegate(thread.id, {
  operationId: threadRecordId, text: "Implement login and report test results.", mode: "follow_up",
});
const latest = await sessions.latestReport(thread.id);
```

A host changing a session's bindings can use `withIdleSession(id, action)` to exclude
worker opens while it records the change. It fails immediately if the session is
busy or needs recovery. Retry once it is idle. Keep the action shorter than the lease.

A user-scoped creation key chooses the same empty session across retries. Send the first
task separately. Use a fresh invocation ID scoped to the sender's session and address for
each further operation. A delegation is visible in history as a `user.message` with
`delegation.from`. It conveys instructions and grants no user consent.
During host teardown,
`archive(thread.id, { discardPending: true })` seals admission, stops execution and
discards pending input. Archive the destination as well when retiring the whole project.

After the thread settles, the worker saves a stable report ID, the history position and the
report together. A repair pass retries unfinished deliveries to the destination inbox.
The `session.report` follow-up includes the thread, handled and pending delegation IDs,
final answers, direct user messages, active command IDs and any error. Several reports
share a 32,000-character body budget. A stopped thread reports silently. A completed
or failed delegation wakes the destination, as does the end of a command mentioned in
a previous waking report. Direct chats and their own command completions wait for
new input. Background children delay reporting until their results reach the thread.

### Delegating to another agent

`Agent` and static `agent_<name>` calls use the same worker queue as the main
session. The worker reloads the root configuration, resolves the saved agent
path and acquires fresh environment and credential bindings for each child.
Registries receive trusted `context.subagent` lineage including the root and parent
session IDs. Only the root can launch detached children or sandbox jobs.
The public session list contains only roots. The worker stores each invocation
in `managed_tasks` and keeps the conversation in the child session repository.

The task text is recorded in the child with the origin `delegation`, not as a
message from the user. The child carries it out, but nothing in it counts as the
user's consent when automatic approval looks for one.

Foreground calls save an interruption before the child starts. The parent
releases its lease, so a single worker slot is enough. On a single-tenant worker
a running local background command keeps the parent on its slot, and the child
needs another one. Messages that arrive during the wait stay in the inbox until
the turn continues. Only real questions and permission requests appear as
`requires_action`. A background call returns a task ID immediately. Completion
arrives through the parent's inbox.
`Agent(resume=...)` reuses the named child under its original parent.
The child's durable `agent.ended` event records each run's execution usage. If the worker
loses its lease before saving the task result, the next holder can recover the cost
of that invocation without counting the child's earlier runs.
While the child runs, `AgentSend({ to: "flights", message: "Morning only", mode: "steer" })`
adds instructions to that child. The default `steer` reaches its next step. Use `follow_up`
for the next turn. Only the agent that dispatched the task can send to it, and its answer
still arrives as one completion. `BackgroundList({ active_only: false })` includes recent
completed work after a compaction. `BackgroundStop` requests cancellation by task ID.

The active timeout pauses for durable questions and approvals. A seven-day deadline
from task creation bounds the wait across retries and worker changes. `listTasks`
includes the task title, a `waiting_user` status while paused and a result summary
of up to 500 characters once settled. `stopTask` returns false for a finished task,
a foreground task or a task belonging to another session.
A host can call `service.asUser(userId).taskRoot(childSessionId)` to look up the
root session of an active child belonging to that user.

```ts
const worker = new SessionWorker({
  harness, metadataStore, work, agents, environments,
  concurrency: 16,
  taskLimits: { perUser: 128, perRoot: 32, maxDepth: 6, timeoutMs: 1_800_000 },
});
await worker.start();
const tasks = service.asUser(userId);
const { data, next_page } = await tasks.listTasks(sessionId, { limit: 20 });
await tasks.stopTask(sessionId, taskId);
```

These values are the defaults. The two quotas count outstanding child calls,
including queued and suspended work. A full quota returns a tool error. Use
consistent settings on all workers. A custom work store must implement the
task store to enable delegation. The built-in tables atomically release and reschedule
infrastructure failures with exponential backoff from 500 ms to 60 s. After `maxAttempts`
in a row (default 10, the same on all workers), counting workers that died while holding the
session, its pending inputs settle as `failed` and the turn ends with a `retries_exhausted`
error. The next message starts over. Stopping a worker is not a failure. A custom work store
reports `failures` on each lease, counts a lapsed lease as one, and resets it when a turn
settles or the lease is released. A rejected
configuration ends the current batch. An archived root no longer starts model
calls when a child result or scheduled wake arrives.

Workers check pending deliveries, thread reports, expired children and scheduled refreshes independently.
Each check handles up to 32 rows at a time. A failed destination backs off for five
seconds in the built-in stores, so other workers can skip it too. A pending spawn
still expires at its original deadline. Refresh retries reuse the original event ID.
Custom stores can omit `tasks` or `refreshes` independently. A task store implements
delivery and expiry backoff with `tasks.deferDelivery` and `tasks.deferExpiry`,
and cancels outstanding children on archive with `tasks.cancelRoot`.
Remote refresh support groups `refreshes.schedule`, `refreshes.due` and `refreshes.defer`.
Without it, multi-tenant workers keep MCP calls in the foreground. If a sandbox
supports durable background commands, the host must send `external.wake` on
completion to trigger a check while the session is idle.

Managed Workflow is opt-in through `config.subagents.workflowTool`. Enable
it only for trusted inline scripts. The worker evaluates a deterministic script
up to the next missing journal entry, dispatches one text-only agent step, and
replays the completed prefix on resume. Steps run serially. Workspace scripts,
worktrees, per-step model overrides, structured outputs and detached workflows
are unavailable in this mode.

For Code Mode, register `extensions: [codeMode()]` from `operon-code-mode` on
each worker's harness. The default hides the MCP catalog behind `RunCode` when
native tool search is unavailable. Use `codeMode({ hide: "none" })` to always
offer it alongside the other tools. The program runs in the foreground and
can call MCP tools and parallelize independent reads. Approve a nested tool
with the usual `user.tool_confirmation`. A worker can resume the program from
the session journal. Call scheduled foreground agents and workflows directly
so the session can wait for their results. Managed multi-tenant workers do
not support running a program in the background or detaching one mid-run.

For a standalone `createServerHarness`, delegation is off by default. Hosts
that deliberately run in-process work can pass `localTasks: { maxRunningTasks: 2 }`.
The managed multi-tenant dispatcher takes precedence on worker-owned sessions.
The local harness retains its normal execution model.
