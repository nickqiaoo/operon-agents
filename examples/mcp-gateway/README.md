# MCP Gateway + Vault

Connect two local mailboxes and ask one Managed agent to search both. Each
account has its own MCP server URL. The agent sees the tools and their results.
Only the gateway uses the mailbox credentials stored in the vault.

## Run

From the workspace root, use Node.js 22.9 or newer and pnpm.

```sh
pnpm install --frozen-lockfile
pnpm --filter operon-managed-agents build
cd examples/mcp-gateway
pnpm start
```

Open [the gateway](http://127.0.0.1:5281) using the exact host printed at
startup. The callback uses a cookie bound to that host. Enter the local sign-in
token from the terminal. The default token changes on restart. The tab keeps
the login in session storage until you sign out or close it.

Both listeners bind to loopback. The scripted model runs locally. The
[mail simulator](http://127.0.0.1:5282) keeps its two sample inboxes, sent mail
and grants in memory. It sends no external mail. Restarting resets the simulator.
Reconnect a mailbox when its grant expires or is rejected.

## Try it

1. Click **Connect account** and allow `work@example.test` on the local consent
   page. Repeat for `personal@example.test`.
2. Start a **New chat**. Choose **Search both mailboxes for Atlas**. The work
   account has a launch checklist and the personal account has a hiking trip.
   Try **Read the personal email** to read the message. Search and read run
   without a prompt.
3. Ask **Reply from my work mailbox**. Check the sender, recipient, subject and
   body. Choose **Deny** to discard the draft or **Allow** to send it. Open
   **View sent mail** to check the result in the simulator.
4. Choose **Revoke access** in the simulator and search the affected mailbox
   again. Choose **Reconnect** in Accounts and approve the same address.
   The original chat works again. **Disconnect** removes the stored tokens and
   blocks the next request immediately.

Each chat captures the user's connected account IDs at creation. Start a new
chat to use a newly added mailbox. Connecting the same mailbox again preserves
its ID. The simulator is shared by everyone using this local example.

## Configuration

Export variables before starting. See [the sample settings](.env.example).

| Variable | Effect |
| --- | --- |
| `PORT`, `MAIL_PORT` | Gateway and simulated provider ports. Defaults are 5281 and 5282. |
| `GATEWAY_TOKENS` | JSON object mapping stable user IDs to distinct sign-in tokens of at least 12 characters. |
| `DATABASE_URL` | Optional dedicated PostgreSQL database. Embedded PGlite uses the same SQL by default. |
| `VAULT_KEY`, `GATEWAY_KEY` | Two independent 32-byte keys in base64. Generate each with `openssl rand -base64 32`. Both are required for external PostgreSQL. |

With PGlite, missing keys are generated as private files (0600) under
`.gateway-data/` alongside the database. Keep that directory private and run
one service per database. Give this example its own database or schema so its
Managed work queue stays separate from other examples.

## How a call reaches the mailbox

- `oauth.ts` uses PKCE and a single-use, ten-minute state bound to the user ID
  and an HttpOnly browser cookie. `vault.ts` stores access and refresh tokens
  together under AES-256-GCM, with the user ID and connection ID as authenticated
  data. It locks one connection row while rotating tokens.
- `agents.ts` exposes `mail_work` and `mail_personal` separately. The live
  credential provider signs a ten-minute JWT for the user, session and allowed
  connections. The host requires approval for each `send_mail` call.
- `gateway.ts` verifies the JWT, checks the user ID and connection status on
  every request, then forwards to the configured mail service. An expired JWT
  returns HTTP 401 so the MCP client can sign again and retry in place. An
  upstream 401 triggers one vault refresh and retry. If access still fails,
  the mailbox needs authorization. Tool calls return a readable error and
  other requests return 403, including the handshake when a chat reopens. The
  agent's instructions explain what that means. Upstream 404 responses pass through.

To use a real provider, replace the simulator with fixed OAuth and MCP endpoints,
register the callback and scopes, and adapt the token exchange, account identity,
tool names and approval preview to that provider. Replace the demo login and
use HTTPS before exposing the service beyond the local machine.

## Test

```sh
pnpm typecheck
pnpm test
GATEWAY_TEST_PG_URL=postgresql://localhost/gateway_test pnpm test
```

The tests run local HTTP servers on ephemeral ports with an in-memory PGlite
database or a dedicated, disposable PostgreSQL database. They exercise OAuth,
token rotation, MCP requests, streaming, approvals and credential isolation.
