# operon-agents-peers

Peers lets independent conversations exchange messages. A lead can create a team and spawn
teammates. The host can also connect existing sessions as equals. Every session keeps its
own tools, approval decisions and conversation history. An ordinary assistant answer stays
private. A peer sends questions, progress and results explicitly.

## Local harness

```ts
import { createHarness } from "operon-agents";
import { fileStore, localRuntime, peers, PEERS_SERVICE } from "operon-agents-peers";
import type { PeerNetworkHandle } from "operon-agents-peers";

const harness = createHarness({
  config: { defaults: { model } },
  extensions: [
    peers({
      runtime: localRuntime(),
      store: fileStore(directory),
      teammates: {
        backend: { description: "Implements server endpoints" },
        reviewer: ({ name }) => ({ title: name, instructions: "Review only." }),
      },
      limits: { maxOutboundPerTurn: 6, mailboxCapacity: 16, maxConsecutive: 50 },
      budget: { maxWakes: 100, maxTotalCost: 20 },
    }),
  ],
});
const network = harness.services.handle<PeerNetworkHandle>(PEERS_SERVICE);
await network.reconcile();
const lead = await harness.sessions.create();
```

Use a persistent session repository alongside `fileStore(directory)` for restart recovery.
Each local installation owns its directory. The store reads existing `cards.json` records
and the local runtime owns `mailbox.json`. Each send gets a fresh ID. The runtime writes
mail before calling `steerTo` and removes it on the matching `message.appended`.
Startup reconciliation resends remaining mail. A crash between those steps can repeat a
message. Drain legacy mail before upgrading as reconciliation drops old-format messages.
For temporary teams use `memoryStore()`.

Each teammate type is a set of local session options or a function of the spawn request.
A teammate inherits the lead's current model unless the host supplies `config.model`.
A type can set `workDir`, `title`, `typeTitle`, `description`, `instructions` and `config`.
The default agent gets the peer protocol, `config.appendSystemPrompt` and the type's
instructions. Set `memberInstructions` to replace the protocol or `false` to omit it.
For a custom agent include `DEFAULT_MEMBER_INSTRUCTIONS` in its own prompt.
Closed sessions resume with stored configuration and the host's `resolveBindings`.

The [file extension example](../../examples/peers-extension) stores data under `host.dataDir`.
A bundle with settings can declare `PEERS_SETTINGS_SCHEMA` in its manifest and spread
`...peersOptionsFromSettings(host.settings)` alongside `runtime` and `store` to read teammate
types and the team budget.

## Managed workers

Install `operon-managed-agents` alongside Peers on the server. The main entry point works
without Managed. The server entry point uses a PostgreSQL pool with `connect()`, an existing
Managed deployment and the same agent and environment registrations as the workers.

```ts
import { createServerHarness } from "operon-agents";
import { peers, PEERS_SERVICE } from "operon-agents-peers";
import type { PeerNetworkHandle } from "operon-agents-peers";
import { managedRuntime, peersDDL, pgStore } from "operon-agents-peers/managed";

// Apply once at deployment alongside the Managed and session schemas.
await pool.query(peersDDL());
const harness = await createServerHarness({
  ...serverOptions,
  extensions: [
    peers({
      runtime: managedRuntime(service),
      store: pgStore(pool),
      teammates: {
        backend: { agent: "backend-dev", environment_id: "node", description: "Implements APIs" },
      },
    }),
  ],
});
const network = harness.services.handle<PeerNetworkHandle>(PEERS_SERVICE).for(ownerKey);
await network.reconcile();
```

Supply the unscoped `SessionService` to the extension on every worker. Derive `ownerKey`
from server authentication for host operations. Tools obtain the owner from the session.
Managed supports root sessions only. Local subagents can also form teams.

The host should run `reconcile()` at startup and periodically for each owner. The two
tables `peer_teams` and `peer_members` persist team usage, membership and unfinished spawns.
A spawn charges the first send while reserving the name and prompt, creates an empty session,
binds it to the member and sends the first task using the member ID as the delivery key.
An error frees the name immediately. Only a crash leaves a reservation for reconciliation.
Managed reuses the member ID to recover the same session and deduplicate its first task
in the Managed inbox. The worker sees the membership on first open.

## Team and Hub

The model can choose only types registered by the host. A lead uses `Team` to create,
spawn, list and send. A member uses `Hub` to list and send. The local tools also expose
`inbox` for pending mail. Here is an exchange between a tester and a backend teammate.

```ts
Team({ op: "create", name: "login" });
Team({ op: "spawn", name: "api", type: "backend", prompt: "Implement sign-in." });
Team({ op: "spawn", name: "tester", type: "reviewer", prompt: "Check sign-in errors." });

// tester gets a receipt with messageId M1
Hub({ op: "send", to: "api", message: "Which code means invalid credentials?" });
// api can answer M1 more than once
Hub({ op: "send", to: "login/tester", replyTo: "M1", message: "Checking the contract." });
Hub({ op: "send", to: "tester", replyTo: "M1", message: "INVALID_PASSWORD" });
Hub({ op: "send", to: "lead", message: "The endpoint is ready." });
Team({ op: "send", to: "login/api", mode: "steer", message: "Keep the existing schema." });
```

Names use 1–48 ASCII letters, digits, underscores or hyphens. Use `team/name` to distinguish
same-named teammates. `lead` addresses the creator of a led team. The receiver sees an
external message with an `id`, an `actor` such as `login/tester`, and a `replyTo` on replies.
The first prompt's ID appears in the spawn receipt. The `to` address selects the recipient.
`replyTo` is a display label. Only the Managed inbox deduplicates deliveries by invocation ID.
Separate invocations get separate IDs even when a provider reuses a tool call ID.

Delivery succeeds when accepted. An idle recipient wakes automatically. During a run the
default `follow_up` queues messages together for the next turn. `steer` reaches the next
step. Mail waits during approval. A Managed stop holds unread mail until new input arrives.
On a local session, queued peer messages can start another turn after cancellation.
Previously accepted mail survives removal and disbanding.

## Pre-arranged teams

Use a local handle or a Managed handle scoped to the authenticated owner. Only the host can
add existing sessions. A busy session rejects the join immediately. Try again when idle.
After a successful join, `Hub` is available for the first incoming peer message.
Session configuration and history stay intact.

```ts
const team = await network.createTeam({ name: "login" });
await network.addMember(team.id, { sessionId: webId, name: "web", description: "Frontend" });
await network.addMember(team.id, { sessionId: apiId, name: "api", description: "Backend" });
const roster = await network.list({ label: team.id });
const member = roster.find(row => row.name === "api")!;
const page = await network.getMemberHistory(member.agentId, { limit: 50 });
const usage = await network.stats(team.id);
await network.removeMember(team.id, "web");
await network.disbandTeam(team.id);
```

A member belongs to one team. A lead may run several. `teammateOf(session)` returns the
mounted member identity. Membership is read from the store on every list and send.
Removing a member or disbanding a team immediately blocks new sends. The host controls
session archival separately.

## Limits and migration

| Option | Scope | Default |
| --- | --- | --- |
| `limits.maxOutboundPerTurn` | One sender in one team and turn | Unlimited |
| `limits.maxConsecutive` | Sends before anyone in the team receives user input | 50 |
| `limits.mailboxCapacity` | Unread messages for one recipient | 16 |
| `budget.maxWakes` | Send attempts to idle or parked recipients | Unlimited |
| `budget.maxTotalCost` | Combined member model cost, excluding the lead | Unlimited |

The lead may coordinate several teams while chatting with the user. Counting its model
cost in every team would charge that work several times. Each team counts the lead's own
sends and wakes in that team and the model usage of its members and their subagents.
Unknown model prices contribute zero. Use a wake limit for unpriced models. Peers checks
limits and counts each attempt before delivery. A delivery error goes directly to the
sender without a retry or refund. Concurrent server writes can briefly exceed mailbox
capacity. `stats(teamId)` returns per-agent counters and totals for that team.

Replace `repo` and visibility policies with `runtime` and `store`. Reuse the existing local
directory and reconcile on startup. Replace tool `interrupt` with `mode`, session
`params.peers.member` with `addMember`, and fleet-wide statistics with `stats(teamId)`.
For multiple teams, aggregate once per distinct team ID.

## Verification

`pnpm typecheck` includes the tests. `pnpm test` runs local coverage and the same contract
on Managed workers backed by PGlite. Set `MANAGED_PG_URL` to a disposable PostgreSQL database
to run the worker contract in an isolated schema there. Tests use a fake model.
