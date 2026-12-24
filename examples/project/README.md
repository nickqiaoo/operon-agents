# Project

A coordinator delegates work to independent Managed sessions. You can talk to a
thread directly, approve its simulated publication and see its report in the
main conversation. One Node process hosts the page, API and worker.

## Start

Use Node 22.9 or newer and pnpm. Run these commands in the repository root.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter operon-example-project start
```

Open [127.0.0.1:5262](http://127.0.0.1:5262/) and enter `demo`. The scripted
model runs locally without credentials. The default database is PGlite in
`.data/database`. Tools, approvals, storage and report delivery use Managed.
Publishing is always simulated, even with a configured model.

## Try the scripted model

1. Select **New project**, enter a name and optionally add a goal and rules.
   Choose **Create project**. In the center conversation, select **Change login
   to OTP and add tests**.
2. Use **View thread** on the **OTP login** card to open the thread on the
   right. Type “Error codes must be strings.” there. While work is running,
   choose **Send now** to steer the next step or **After this turn** to queue
   a follow-up. Enter sends a message and Shift+Enter starts a new line.
3. Close the tab while the worker runs. Reopen the page and sign in.
   In **Overview**, open **OTP login** under **Waiting on you**. Select
   **Approve** to simulate publishing. Only you can grant approval.
4. Read the coordinator’s summary in the center conversation. You can keep
   chatting in a thread or use **+** next to **Threads** to start one yourself.
   Direct conversations stay in the thread unless it is also handling a
   coordinator assignment.
5. To stop a running turn, clear its input and select **Stop turn**. Send
   a message to resume. The menu beside **Overview** lets you view the goal
   and rules or **Archive project**. Archiving stops all work and discards
   pending assignments. The history stays readable.

On a phone, **Overview** opens over the conversation. Close the panel to
return to the main chat. A dot on the button flags threads that need you.

## How it works

- The [coordinator](server/agents.ts) has four tools. It can start, message,
  stop and list threads. Use `steer` to amend running work at the next step
  or `follow_up` to wait for the next turn. Every thread uses the same agent
  with a single approval-gated tool, `project_publish`.
- [Threads](server/threads.ts) reserve a unique start key and the first prompt
  together. A stable operation ID identifies the Managed session and its first
  message. [Startup recovery](server/maintenance.ts) finishes incomplete starts.
  Managed deduplicates later assignments by operation ID. A retry counts toward
  the limit of 20 consecutive coordinator assignments. A new user message
  resets the count.
- Managed sends reports for completed or failed assignments to the coordinator.
  Stopping a thread leaves unread assignments queued until the next message.
  [Overview](server/overview.ts) shows thread status and pending approvals.
  Each conversation reads the latest 100 events and looks further back for
  unanswered approvals. The [web client](web/app.ts) subscribes before fetching
  a fresh snapshot on reconnect.

## Configuration

Export any variables before starting. [The example configuration](.env.example)
shows the format.

| Variable | Meaning |
| --- | --- |
| `PORT` | Loopback HTTP port, default `5262` |
| `DATABASE_URL` | A dedicated PostgreSQL database. Omit to use PGlite with the same SQL. |
| `PROJECT_USERS` | JSON array of distinct `userId` and `token` pairs |
| `PROJECT_MODEL` | Optional `provider/model` identifier. Requires explicit `PROJECT_USERS` and the provider's credentials. |

The server derives the user ID from the token. The browser keeps the token in session
storage. Replace the demo token with long random tokens before using a real
model. Keep this example on loopback or behind authenticated HTTPS. Start with
a fresh database and keep each service's Managed work queue separate.

## Verify

```sh
pnpm --filter operon-example-project typecheck
pnpm --filter operon-example-project test
```

The tests use fake models and an in-memory PGlite instance. For PostgreSQL,
set `PROJECT_TEST_PG_URL` to a fresh disposable database. The tests leave their
rows in that database.
