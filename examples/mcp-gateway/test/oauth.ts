import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { database } from "../server/database.ts";
import { Gateway } from "../server/gateway.ts";
import { MockMail } from "../server/mock-mail.ts";
import { oauth } from "../server/oauth.ts";
import { loadKey, schema, Vault } from "../server/vault.ts";

const directory = await mkdtemp(join(tmpdir(), "mail-keys-"));
delete process.env.DATABASE_URL;
delete process.env.VAULT_KEY;
try {
  const local = await loadKey("VAULT_KEY", directory);
  assert.equal(local.length, 32);
  assert.deepEqual(await loadKey("VAULT_KEY", directory), local);
  assert.equal((await stat(join(directory, "vault_key"))).mode & 0o777, 0o600);
  process.env.DATABASE_URL = "external";
  await assert.rejects(loadKey("VAULT_KEY", directory), /VAULT_KEY is required/);
  process.env.GATEWAY_KEY = "invalid";
  await assert.rejects(loadKey("GATEWAY_KEY", directory), /32 bytes/);
  process.env.GATEWAY_KEY = local.toString("base64");
  assert.deepEqual(await loadKey("GATEWAY_KEY", directory), local);
  console.log("PASS persistent private keys, external database requires explicit keys");
} finally { await rm(directory, { recursive: true, force: true }); }

const pool = await database(schema, process.env.GATEWAY_TEST_PG_URL);
const key = randomBytes(32);
const userId = "oauth-" + randomUUID();
const work = "work@example.test";
const personal = "personal@example.test";
const client = new Hono<{ Variables: { userId: string } }>();
const provider = new Hono();

async function listen(fetch: Hono["fetch"]) {
  let ready!: (url: string) => void;
  const url = new Promise<string>(resolve => { ready = resolve; });
  const server = serve({ fetch, hostname: "127.0.0.1", port: 0 }, info => ready("http://127.0.0.1:" + info.port));
  return { url: await url, server };
}

const app = await listen(client.fetch);
const mail = new MockMail(app.url + "/oauth/callback", 1);
const grants: { access_token: string; refresh_token: string }[] = [];
provider.use("/token", async (c, next) => {
  await next();
  if (c.res.ok) grants.push(await c.res.clone().json());
});
const closed = new AbortController();
const calls: { body: string; authorized: boolean; grant: number }[] = [];
let forwarded!: Headers;
let followed = false;
provider.get("/mcp", c => {
  forwarded = c.req.raw.headers;
  c.req.raw.signal.addEventListener("abort", () => closed.abort());
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode("data: first\n\n")); },
    cancel() { closed.abort(); },
  });
  return new Response(stream, { headers: {
    "content-type": "text/event-stream", "mcp-session-id": "upstream", "mcp-protocol-version": "2025-06-18",
    "set-cookie": "secret=private", connection: "keep-alive, Retry-After", "retry-after": "60",
  } });
});
provider.delete("/mcp", c => c.text("Session expired", 404));
provider.post("/mcp", async c => {
  const body = await c.req.text();
  if (JSON.parse(body).method === "initialize") return c.redirect("/private");
  const authorized = c.req.header("authorization") === "Bearer " + grants.at(-1)!.access_token;
  calls.push({ body, authorized, grant: grants.length });
  return c.text("Unauthorized", 401);
});
provider.get("/private", c => {
  followed = true;
  return c.text("Redirect followed");
});
provider.route("/", mail.app);
const upstream = await listen(provider.fetch);
const vault = new Vault(pool, key, upstream.url);
const replica = new Vault(pool, key, upstream.url);
client.use("/api/*", async (c, next) => {
  c.set("userId", userId);
  await next();
});
client.route("/", oauth(vault, app.url));
const gateway = new Gateway(vault, randomBytes(32), app.url);
client.route("/", gateway.app);

async function post(path: string, id?: string) {
  return fetch(app.url + "/api/" + path, {
    method: "POST", body: JSON.stringify({ id }), headers: { "Content-Type": "application/json" },
  });
}

async function begin(account: string, id?: string) {
  const response = await post("connect", id);
  assert.equal(response.status, 200);
  const cookie = response.headers.get("set-cookie")!;
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Lax/i);
  assert.match(cookie, /Max-Age=600/i);
  const url = new URL((await response.json()).url);
  assert.equal(url.origin, upstream.url);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert(!url.searchParams.has("code_verifier"));
  const form = await fetch(url);
  assert.equal(form.status, 200);
  assert((await form.text()).includes(account));
  url.searchParams.set("account", account);
  const approval = await fetch(upstream.url + "/authorize", {
    method: "POST", body: url.searchParams, redirect: "manual",
  });
  assert.equal(approval.status, 303);
  const callback = new URL(approval.headers.get("location")!);
  assert.equal(callback.origin, app.url);
  const state = url.searchParams.get("state")!;
  assert.equal(callback.searchParams.get("state"), state);
  return { callback, state, cookie: cookie.split(";")[0]! };
}

async function complete(flow: Awaited<ReturnType<typeof begin>>, cookie = flow.cookie) {
  const response = await fetch(flow.callback, { redirect: "manual", headers: { cookie } });
  assert.equal(response.status, 303);
  return decodeURIComponent(response.headers.get("location")!);
}

async function connect(account: string, id?: string) {
  assert.equal(await complete(await begin(account, id)), "/");
  return (await vault.list(userId)).find(c => c.account === account)!;
}

async function stored(id: string) {
  const { rows } = await pool.query("SELECT * FROM mail_connections WHERE id=$1", [id]);
  return rows[0]!;
}

async function assertRevoked(refresh: string) {
  const response = await fetch(upstream.url + "/token", {
    method: "POST", body: new URLSearchParams({
      client_id: "mcp-gateway", grant_type: "refresh_token", refresh_token: refresh,
    }),
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "invalid_grant");
}

async function proxy(id: string) {
  const url = app.url + "/mcp/" + id;
  const authorization = "Bearer " + await gateway.sign(userId, randomUUID(), [id]);
  const response = await fetch(url, {
    signal: AbortSignal.timeout(5000),
    headers: {
      authorization, cookie: "browser=private", accept: "text/event-stream", te: "trailers",
      "mcp-session-id": "client", "mcp-protocol-version": "2025-06-18", "last-event-id": "42",
      "mcp-method": "tools/call", "mcp-name": "search_mail", "mcp-param-folder": "inbox",
    },
  });
  assert.equal(response.status, 200);
  assert.equal(forwarded.get("mcp-session-id"), "client");
  assert.equal(forwarded.get("mcp-protocol-version"), "2025-06-18");
  assert.equal(forwarded.get("last-event-id"), "42");
  assert.equal(forwarded.get("mcp-method"), "tools/call");
  assert.equal(forwarded.get("mcp-name"), "search_mail");
  assert.equal(forwarded.get("mcp-param-folder"), "inbox");
  assert(forwarded.get("authorization") === "Bearer " + grants.at(-1)!.access_token);
  assert(!forwarded.has("cookie") && !forwarded.has("te"));
  assert.equal(response.headers.get("mcp-session-id"), "upstream");
  assert.equal(response.headers.get("mcp-protocol-version"), "2025-06-18");
  assert(!response.headers.has("set-cookie") && !response.headers.has("retry-after"));
  const reader = response.body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "data: first\n\n");
  const canceled = once(closed.signal, "abort", { signal: AbortSignal.timeout(3000) });
  // The Node adapter may log an aborted stream while it tears down the response.
  const original = console.error;
  const errors: unknown[] = [];
  console.error = (...args) => errors.push(...args);
  try {
    await reader.cancel();
    await canceled;
  } finally { console.error = original; }
  assert(errors.every(error => String(error) === "Error: aborted"));

  const missing = await fetch(url, { method: "DELETE", headers: { authorization } });
  assert.equal(missing.status, 404);
  assert.equal(await missing.text(), "Session expired");
  const send = (method: string) => fetch(url, {
    method: "POST", headers: { authorization, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
  });
  const redirect = await send("initialize");
  assert.equal(redirect.status, 502);
  assert(!redirect.headers.has("location") && !followed);

  const denied = await send("tools/call");
  assert.equal(denied.status, 200);
  const error = await denied.json();
  assert.equal(error.id, 1);
  assert.equal(error.result.isError, true);
  assert(error.result.content[0].text.includes(work));
  assert.equal((await stored(id)).status, "reconnect");
  await assertRevoked(grants.at(-1)!.refresh_token);
  assert.equal((await send("initialize")).status, 403);
  assert.equal(calls.length, 2);
  assert(calls.every(call => call.authorized && call.body === calls[0]!.body));
  assert.equal(calls[1]!.grant, calls[0]!.grant + 1);
  console.log("PASS proxy stream, cancellation, header isolation, redirects, 404 and one retry on repeated 401");
}

try {
  const stale = await begin(work);
  await pool.query("UPDATE mail_authorizations SET expires_at=now() WHERE state=$1", [stale.state]);
  assert.match(await complete(stale), /expired/);
  const flow = await begin(work);
  assert.match(await complete(flow, ""), /same browser/);
  assert.match(await complete(flow, "mail_" + flow.state + "=another-device"), /same browser/);
  assert.equal(grants.length, 0);
  const callbacks = await Promise.all([complete(flow), complete(flow)]);
  assert.deepEqual(callbacks.sort(), ["/", "/?error=Invalid or expired authorization. Start again in the same browser."]);
  assert.equal(grants.length, 1);
  const [first] = await vault.list(userId);
  assert(first);
  const duplicate = await connect(work);
  assert.deepEqual(duplicate, first);
  await assertRevoked(grants[0]!.refresh_token);
  assert.equal((await vault.list(userId)).length, 1);
  assert.match(await complete(await begin(personal, first.id)), /different mailbox/);
  assert.deepEqual(await vault.list(userId), [first]);
  console.log("PASS single-use state, expiry, browser binding, duplicate grant and account pinning");

  const other = await connect(personal);
  assert.notEqual(first.id, other.id);
  const row = await stored(other.id);
  assert(row.sealed instanceof Uint8Array);
  for (const token of [grants.at(-1)!.access_token, grants.at(-1)!.refresh_token]) {
    assert(!Buffer.from(row.sealed).includes(token));
    assert(!JSON.stringify(await vault.list(userId)).includes(token));
  }
  await pool.query("UPDATE mail_connections SET user_id=$2 WHERE id=$1", [other.id, userId + "-other"]);
  await assert.rejects(vault.access(userId + "-other", other.id), /authenticat/i);
  const different = (await stored(first.id)).sealed;
  await pool.query("UPDATE mail_connections SET user_id=$2,sealed=$3 WHERE id=$1", [other.id, userId, different]);
  await assert.rejects(vault.access(userId, other.id), /authenticat/i);
  await pool.query("UPDATE mail_connections SET sealed=$2 WHERE id=$1", [other.id, row.sealed]);
  assert.equal(await vault.access("someone-else", other.id), undefined);
  console.log("PASS encrypted credentials are bound to both user and connection IDs");

  const before = await vault.access(userId, other.id);
  assert(before?.token);
  const refresh = grants.at(-1)!.refresh_token;
  await delay(1100);
  const previous = mail.refreshes;
  const readers = Array.from({ length: 12 }, (_, i) => i % 2 ? replica : vault);
  const reads = await Promise.all(readers.map(v => v.access(userId, other.id)));
  assert.equal(mail.refreshes, previous + 1);
  assert(reads[0]?.token && reads[0].token !== before.token);
  assert(reads.every(item => item?.token === reads[0]?.token));
  await assertRevoked(refresh);
  await Promise.all(readers.map(v => v.access(userId, other.id, reads[0]!.token)));
  assert.equal(mail.refreshes, previous + 2);
  await vault.reject(userId, other.id, reads[0].token);
  assert.equal((await stored(other.id)).status, "connected");
  console.log("PASS simultaneous expiry and forced retries each rotate once across Vault instances");

  const cancel = await fetch(upstream.url + "/cancel", {
    method: "POST", body: new URLSearchParams({ account: personal }), redirect: "manual",
  });
  assert.equal(cancel.status, 303);
  assert.deepEqual(await vault.access(userId, other.id, grants.at(-1)!.access_token), { account: personal });
  assert.equal((await stored(other.id)).status, "reconnect");
  assert.equal((await stored(other.id)).sealed, null);
  assert.deepEqual(await connect(personal, other.id), other);
  await vault.reject(userId, other.id, grants.at(-1)!.access_token);
  assert.equal((await stored(other.id)).status, "reconnect");
  assert.deepEqual(await connect(personal, other.id), other);
  assert.equal((await post("disconnect", other.id)).status, 200);
  assert.equal((await stored(other.id)).sealed, null);
  assert.equal(await replica.access(userId, other.id), undefined);
  await assertRevoked(grants.at(-1)!.refresh_token);
  await proxy(first.id);
  assert.deepEqual(await connect(personal), other);
  upstream.server.close();
  assert(await vault.disconnect(userId, other.id));
  assert.equal(await vault.access(userId, other.id), undefined);
  assert.equal((await stored(other.id)).sealed, null);
  console.log("PASS reconnect after rejection, remote revocation and local disconnect even during outage");
} finally {
  app.server.close();
  if (upstream.server.listening) upstream.server.close();
  await pool.end?.();
}
