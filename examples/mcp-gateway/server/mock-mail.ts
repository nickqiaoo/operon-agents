import { createHash, randomBytes, randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Hono } from "hono";
import { html } from "hono/html";
import { z } from "zod";

type Message = { id: string; from: string; to: string; subject: string; body: string };
type Grant = { account: string; access: string; expires: number };
type Code = { account: string; challenge: string; expires: number };

function secret() {
  return randomBytes(32).toString("base64url");
}

function page(title: string, content: ReturnType<typeof html>) {
  return html`<!doctype html>
    <html lang="en"><head><meta charset="utf-8"><title>${title}</title>
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <link rel="icon" href="data:,">
    <style>
      :root { color-scheme: light dark; font: 16px/1.5 system-ui,sans-serif }
      body { margin: 0; background: light-dark(#f3f5f8,#14161b); color: light-dark(#202633,#edf0f6) }
      main { margin: 10vh auto; max-width: 440px; padding: 0 18px; overflow-wrap: anywhere }
      h1 { margin: 4px 0 16px; font-size: 1.65rem; line-height: 1.25; letter-spacing: -.03em }
      h2 { font-size: 1rem; margin: 0 }
      section { border-radius: 22px; padding: 22px; margin: 18px 0; background: light-dark(white,#21242a) }
      small { color: light-dark(#536075,#bdc5d4) }
      p { margin: 8px 0 14px; white-space: pre-wrap }
      article { border-top: 1px solid light-dark(#e5e7ed,#3b4049); padding-top: 12px; margin-top: 12px }
      button { width: 100%; padding: 12px; border-radius: 12px; border: none; font: inherit; font-weight: 550;
        color: white; background: #205fce; margin-top: 10px; cursor: pointer }
      button:hover { filter: brightness(1.1) }
      .revoke { background: light-dark(#f6eded,#402830); color: light-dark(#a23939,#ffbaba) }
    </style></head><body><main><small>Local mail simulator</small><h1>${title}</h1>${content}</main></body></html>`;
}

export class MockMail {
  readonly app = new Hono();
  refreshes = 0;
  calls = 0;
  private readonly codes = new Map<string, Code>();
  private readonly grants = new Map<string, Grant>();
  private readonly mailboxes = new Map<string, Message[]>([
    ["work@example.test", [{
      id: "work-1", from: "mira@example.test", to: "work@example.test",
      subject: "Atlas project launch", body: "Can you confirm the release checklist by Thursday?",
    }]],
    ["personal@example.test", [{
      id: "personal-1", from: "leo@example.test", to: "personal@example.test",
      subject: "Atlas hiking trip", body: "Our cabin is booked for Saturday. Can you bring the trail map?",
    }]],
  ]);

  constructor(redirectUri: string, ttlSeconds = 90) {
    const app = this.app;
    app.onError((_error, c) => c.text("Mail unavailable", 500));
    app.use("*", async (c, next) => {
      c.header("Cache-Control", "no-store");
      c.header("Referrer-Policy", "same-origin");
      const origin = c.req.header("Origin");
      if (c.req.method === "POST" && origin && origin !== new URL(c.req.url).origin) {
        return c.text("Invalid origin", 403);
      }
      await next();
    });

    const consent = z.object({
      client_id: z.literal("mcp-gateway"),
      redirect_uri: z.literal(redirectUri),
      response_type: z.literal("code"),
      state: z.string().min(1),
      code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
      code_challenge_method: z.literal("S256"),
    });
    app.get("/authorize", c => {
      const params = consent.safeParse(c.req.query());
      if (!params.success) return c.text("Invalid authorization request", 400);
      return c.html(page("Connect a mailbox", html`
        <section>
          <p>Allow MCP Gateway to search, read and send mail in the account you choose.</p>
          <form method="post" action="/authorize">
            ${Object.entries(params.data).map(([key, value]) => html`<input type="hidden" name="${key}" value="${value}">`)}
            ${[...this.mailboxes.keys()].map(account =>
              html`<button name="account" value="${account}">Allow ${account}</button>`)}
          </form>
        </section>
        <small>This is a local simulation. No real email is sent.</small>`));
    });

    app.post("/authorize", async c => {
      const form = await c.req.parseBody();
      const params = consent.safeParse(form);
      const account = form.account;
      if (!params.success || typeof account !== "string" || !this.mailboxes.has(account)) {
        return c.text("Invalid authorization request", 400);
      }
      const code = secret();
      this.codes.set(code, { account, challenge: params.data.code_challenge, expires: Date.now() + 60_000 });
      const callback = new URL(redirectUri);
      callback.searchParams.set("code", code);
      callback.searchParams.set("state", params.data.state);
      return c.redirect(callback.href, 303);
    });

    app.post("/token", async c => {
      const form = await c.req.parseBody();
      if (form.client_id !== "mcp-gateway") return c.json({ error: "invalid_client" }, 400);
      let account: string;
      if (form.grant_type === "authorization_code") {
        const key = String(form.code);
        const code = this.codes.get(key);
        this.codes.delete(key);
        if (typeof form.code_verifier !== "string") return c.json({ error: "invalid_grant" }, 400);
        const challenge = createHash("sha256").update(form.code_verifier).digest("base64url");
        if (!code || code.expires <= Date.now() || form.redirect_uri !== redirectUri || challenge !== code.challenge) {
          return c.json({ error: "invalid_grant" }, 400);
        }
        account = code.account;
      } else if (form.grant_type === "refresh_token") {
        const token = String(form.refresh_token);
        const grant = this.grants.get(token);
        if (!grant) return c.json({ error: "invalid_grant" }, 400);
        this.grants.delete(token);
        this.refreshes++;
        account = grant.account;
      } else {
        return c.json({ error: "unsupported_grant_type" }, 400);
      }
      const access = secret();
      const refresh = secret();
      this.grants.set(refresh, { account, access, expires: Date.now() + ttlSeconds * 1000 });
      return c.json({ account, access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: ttlSeconds });
    });

    app.post("/revoke", async c => {
      this.grants.delete(String((await c.req.parseBody()).token));
      return c.body(null, 200);
    });

    app.get("/", c => c.html(page("Sent mail", html`
      ${[...this.mailboxes].map(([account, messages]) => {
        const sent = messages.filter(m => m.from === account);
        return html`<section>
          <h2>${account}</h2>
          ${sent.length ? sent.map(m => html`
            <article><small>To ${m.to}</small><p><strong>${m.subject}</strong></p><p>${m.body}</p></article>`
          ) : html`<p>No messages sent.</p>`}
          <form method="post" action="/cancel"><button class="revoke" name="account" value="${account}">Revoke access</button></form>
        </section>`;
      })}`)));

    app.post("/cancel", async c => {
      const { account } = await c.req.parseBody();
      for (const [token, grant] of this.grants) {
        if (grant.account === account) this.grants.delete(token);
      }
      return c.redirect("/", 303);
    });

    app.all("/mcp", async c => {
      const auth = c.req.header("Authorization");
      const grant = [...this.grants.values()].find(g => auth === `Bearer ${g.access}`);
      if (!grant || grant.expires <= Date.now()) return c.text("Invalid token", 401);
      if (c.req.method !== "POST") return c.text("POST required", 405, { Allow: "POST" });
      const server = this.server(grant.account);
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      return transport.handleRequest(c.req.raw);
    });
  }

  private server(account: string) {
    const messages = this.mailboxes.get(account)!;
    const server = new McpServer({ name: "mock-mail", version: "1.0.0" });
    const result = (data: unknown) => {
      this.calls++;
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    };
    server.registerTool("search_mail", {
      description: `Search ${account}. Use an empty query to list all messages.`,
      inputSchema: { query: z.string() },
    }, ({ query }) => {
      const term = query.toLowerCase();
      return result(messages
        .filter(m => [m.from, m.to, m.subject, m.body].some(value => value.toLowerCase().includes(term)))
        .map(({ id, from, to, subject }) => ({ id, from, to, subject })));
    });
    server.registerTool("read_mail", {
      description: `Read a message in ${account} by ID.`,
      inputSchema: { id: z.string() },
    }, ({ id }) => {
      const message = messages.find(m => m.id === id);
      return message ? result(message) : { ...result("Message not found."), isError: true };
    });
    server.registerTool("send_mail", {
      description: `Send a message from ${account}.`,
      inputSchema: { to: z.string(), subject: z.string(), body: z.string() },
    }, ({ to, subject, body }) => {
      const id = randomUUID();
      messages.push({ id, from: account, to, subject, body });
      return result({ id, from: account, to, subject });
    });
    return server;
  }
}
