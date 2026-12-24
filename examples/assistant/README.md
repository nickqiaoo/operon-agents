# Personal assistant

Create a personal assistant and give it a role. Each assistant has a long-lived
Managed conversation and can delegate work to background agents while you chat.
One TypeScript process serves the page and runs the worker. The demo uses a
local scripted model and an embedded database by default.

## Run

From the workspace root, use Node.js 22.9 or newer and pnpm.

```sh
pnpm install --frozen-lockfile
pnpm build
cd examples/assistant
pnpm start
```

Open [the assistant](http://127.0.0.1:5271), enter the token printed at startup
and create an assistant. The default token changes on restart. Its local account
and data persist in `.assistant-data/`. Keep that directory private. The browser
keeps the token in tab-scoped session storage. Sign out when finished.

The server binds to loopback. Export any variables from [.env.example](.env.example)
before starting. To load a local file explicitly, run
`node --env-file=.env --import tsx server/main.ts`.

| Variable | Effect |
| --- | --- |
| `PORT` | Defaults to 5271. |
| `DATABASE_URL` | A PostgreSQL connection string. The default embedded PGlite runs the same schema and SQL. |
| `ASSISTANT_TOKENS` | JSON object mapping stable account IDs to distinct bearer tokens, each at least 12 characters. The server derives ownership from the token. |
| `ASSISTANT_MODEL` and `ASSISTANT_MODEL_KEY` | Set both to use a registered provider/model and its key. The default scripted model runs locally. |

**Use a dedicated PostgreSQL database or schema per service.** In particular,
Assistant and Project must have separate Managed work queues. Point the two
`DATABASE_URL` values at different databases, or configure different search
paths and grant each role access to its own schema. The service creates its
tables on startup. Use a single service process per database in this example.
Use HTTPS and replace the example authentication before exposing it outside a
trusted machine.

## Try the scripted model

1. Choose **Find Friday flights to Shanghai and draft a leave email** in the
   conversation. The main agent uses `Agent` to start two background agents.
   The flight search takes about twelve seconds. The mail agent waits for approval.
2. Send **Morning only** during the search. The main agent forwards the change
   with `AgentSend`. If the main agent is in the middle of a turn, choose
   **Send now** for the next step or **After this turn** for a follow-up. Enter
   sends the message and Shift+Enter starts a new line.
3. Click the assistant’s avatar to see both background tasks. Select the
   waiting task to find its request in the conversation. You can keep chatting
   while the draft waits. Close the page and reopen it. Sign in again if needed.
4. Choose **Allow** or **Deny** on the email card. Results return to the
   conversation automatically. Send **Tasks** to have the main agent use
   `BackgroundList` to retrieve earlier results, even after context compaction.

With the composer empty, **Stop turn** replaces **Send** while the main agent is
running. It interrupts the main conversation. Background agents keep working and their
results wait until you resume the conversation with a new message. To stop a
single background agent, click the avatar and use **Stop task** on its row.

Open **Chats** to switch assistants, create another one or sign out. The
conversation shows up to 100 recent user messages and `send_to_user` replies.
Internal narration stays private. The conversation also shows execution errors,
pending approvals and questions. Pick an option or write your own answer, then
choose **Submit answer**. The page subscribes over SSE and reloads the current
state on reconnect. Closing a tab leaves work running.

The scripted model recognizes a few example phrases. Flights and mail use
sample data. Approving a draft never sends real mail. Selecting a remote model
sends session context to that provider.

## Verify

```sh
pnpm typecheck
pnpm test
```

The test uses an in-memory PGlite instance and a fake model. To run the same
test on PostgreSQL, set `ASSISTANT_TEST_PG_URL` to a dedicated disposable test
database. The test creates and retains rows there. It covers live changes,
a simulated two-hour approval wait, actual context compaction, account
isolation, cancellation and pending approvals in a long conversation.
