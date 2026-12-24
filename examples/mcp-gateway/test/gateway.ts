import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { format } from "node:util";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { SignJWT, jwtVerify } from "jose";
import { database } from "../server/database.ts";
import { Gateway } from "../server/gateway.ts";
import { MockMail } from "../server/mock-mail.ts";
import { service } from "../server/service.ts";
import { schema, Vault } from "../server/vault.ts";

async function listen(app: Hono) {
  let ready!: (url: string) => void;
  const origin = new Promise<string>(resolve => { ready = resolve; });
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, info => ready("http://127.0.0.1:" + info.port));
  return { origin: await origin, server };
}

const pool = await database(schema, process.env.GATEWAY_TEST_PG_URL);
const host = new Hono();
const app = await listen(host);
const upstream = new Hono();
const mail = new MockMail(app.origin + "/oauth/callback");
const secrets = new Set<string>();
const responses: string[] = [];
const logs: string[] = [];
const output = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
console.log = console.info = console.warn = console.error = console.debug = (...args) => { logs.push(format(...args)); };
upstream.use("/token", async (c, next) => {
  await next();
  if (!c.res.ok) return;
  const tokens = await c.res.clone().json();
  secrets.add(tokens.access_token);
  secrets.add(tokens.refresh_token);
});
let expiredAuthorization = "";
upstream.use("/mcp", async (c, next) => {
  if (c.req.header("authorization") === expiredAuthorization) return c.text("Access expired", 401);
  await next();
});
upstream.route("/", mail.app);
const remote = await listen(upstream);
const key = randomBytes(32);
const vault = new Vault(pool, randomBytes(32), remote.origin);
const gateway = new Gateway(vault, key, app.origin);
const owner = "alice-" + randomUUID();
const other = "bob-" + randomUUID();
const runtime = await service(gateway, new Map([["login-a", owner], ["login-b", other]]));
const work = "work@example.test";
const personal = "personal@example.test";
let expireNextCall = false;
const requests: { token: string; method: string; status: number }[] = [];
host.use("/mcp/:id", async (c, next) => {
  const token = c.req.header("authorization")?.slice(7);
  if (token && c.req.method === "POST") {
    const { method } = await c.req.raw.clone().json();
    const { payload } = await jwtVerify(token, key, { audience: "mcp-gateway", algorithms: ["HS256"] });
    assert.equal(payload.exp! - payload.iat!, 600);
    secrets.add(token);
    // Expire just the first tool request after discovery. No wall-clock sleep or test-only provider.
    if (expireNextCall && method === "tools/call") {
      expireNextCall = false;
      const expired = await new SignJWT(payload).setProtectedHeader({ alg: "HS256" }).setExpirationTime(1).sign(key);
      secrets.add(expired);
      c.req.raw.headers.set("authorization", "Bearer " + expired);
    }
    await next();
    requests.push({ token, method, status: c.res.status });
  } else await next();
});
host.route("/", runtime.app);

async function api(path: string, body?: object, login = "login-a", status = 200) {
  const response = await fetch(app.origin + "/api/" + path, {
    method: body ? "POST" : "GET",
    headers: { authorization: "Bearer " + login, "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
  const result = await response.text();
  responses.push(JSON.stringify([...response.headers]), result);
  assert.equal(response.status, status, path + " returned " + response.status);
  return { data: JSON.parse(result), cookie: response.headers.get("set-cookie")?.split(";")[0] };
}

async function connect(account: string, id?: string, login = "login-a") {
  const { data, cookie } = await api("connect", { id }, login);
  const form = new URL(data.url).searchParams;
  form.set("account", account);
  const consent = await fetch(remote.origin + "/authorize", { method: "POST", body: form, redirect: "manual" });
  assert.equal(consent.status, 303);
  const callback = await fetch(consent.headers.get("location")!, { headers: { cookie: cookie! }, redirect: "manual" });
  assert.equal(callback.headers.get("location"), "/");
  responses.push(JSON.stringify([...callback.headers]));
  const accounts = (await api("home", undefined, login)).data.accounts;
  const restored = accounts.find((a: { account: string }) => a.account === account);
  assert.equal(restored.status, "connected");
  return restored.id as string;
}

async function status(id: string, token?: string) {
  const response = await fetch(app.origin + "/mcp/" + id, {
    headers: token ? { authorization: "Bearer " + token } : {},
  });
  await response.body?.cancel();
  return response.status;
}

async function send(id: string, input: string | { id: string; result: "allow" | "deny" }) {
  const path = "chats/" + id;
  if (typeof input === "string") await api(path + "/message", { text: input });
  else await api(path + "/respond", input);
  for (let tries = 0; tries < 150; tries++) {
    await delay(80);
    const { data } = await api(path);
    if (data.error) throw new Error(data.error);
    if (!data.busy && (data.approval || data.messages.at(-1)?.role === "assistant")) return data;
  }
  throw new Error("Mail assistant did not finish");
}

async function assertPrivate(chat: string) {
  const events = await runtime.sessions.for(owner).listEvents(chat, { limit: 1000 });
  assert(events.data.some(e => e.type === "agent.tool_result"));
  const sources = new Map([
    ["logs", logs.join("\n")], ["API", responses.join("\n")], ["events", JSON.stringify(events)],
  ]);
  for (const table of ["session_meta", "session_log", "session_state", "session_blob", "managed_sessions",
    "managed_session_work", "managed_session_events", "mail_connections", "mail_authorizations"]) {
    const { rows } = await pool.query("SELECT row_to_json(t)::text AS data FROM " + table + " t");
    sources.set(table, rows.map(row => row.data).join("\n"));
  }
  for (const [source, value] of sources) {
    for (const secret of secrets) {
      assert(!value.includes(secret) && !value.includes(Buffer.from(secret).toString("hex")), "Credential in " + source);
    }
  }
  assert(secrets.size >= 8 && requests.length > 0);
}

try {
  await api("home", undefined, "unknown", 401);
  await api("chats", {}, "login-a", 409);
  const first = await connect(work);
  const original = (await api("chats", {})).data.id;
  const second = await connect(personal);
  const foreign = await connect(work, undefined, "login-b");
  assert.notEqual(first, foreign);
  await api("chats", { connections: [foreign] }, "login-a", 400);
  await api("chats/" + original, undefined, "login-b", 404);
  assert.equal(await status(first), 401);
  assert.equal(await status(first, "invalid"), 401);
  const credential = await gateway.sign(owner, original, [first]);
  secrets.add(credential);
  assert.equal(await status(second, credential), 403);
  assert.equal(await status(foreign, await gateway.sign(owner, original, [foreign])), 403);
  assert.equal(await status(first, await new SignJWT({ ownerKey: owner, sessionId: original, connections: [first] })
    .setProtectedHeader({ alg: "HS256" }).setAudience("other").setExpirationTime("10m").sign(key)), 401);
  assert.equal(await status(first, await new SignJWT({ ownerKey: owner, sessionId: original, connections: [first] })
    .setProtectedHeader({ alg: "HS384" }).setAudience("mcp-gateway").setExpirationTime("10m").sign(key)), 401);
  output.log("PASS login, JWT audience and algorithm, owner and per-session mailbox scope");

  expireNextCall = true;
  const one = await send(original, "Search both mailboxes for Atlas");
  assert.match(one.messages.at(-1).text, /Atlas project launch/);
  assert.doesNotMatch(one.messages.at(-1).text, /personal|hiking/);
  assert.equal(mail.calls, 1);
  const attempts = requests.filter(r => r.method === "tools/call");
  assert.deepEqual(attempts.map(r => r.status), [401, 200]);
  assert(attempts[0]!.token !== attempts[1]!.token);
  assert.equal(requests.filter(r => r.method === "initialize").length, 1);
  const { payload } = await jwtVerify(attempts[1]!.token, key);
  assert.equal(payload.ownerKey, owner);
  assert.equal(payload.sessionId, original);
  assert.deepEqual(payload.connections, [first]);
  output.log("PASS expired session JWT replaced on the same MCP connection, tool ran once");

  expiredAuthorization = "Bearer " + (await vault.access(owner, first))!.token;
  const refreshes = mail.refreshes;
  // The stateless mail server answers authenticated GETs with 405.
  const statuses = await Promise.all(Array.from({ length: 8 }, () => status(first, credential)));
  assert(statuses.every(code => code === 405));
  assert.equal(mail.refreshes, refreshes + 1);
  output.log("PASS simultaneous upstream rejections share one refresh and preserve the session JWT");

  const chat = (await api("chats", {})).data.id;
  const both = await send(chat, "搜一下两个邮箱里关于 Atlas 的邮件");
  const summary = both.messages.at(-1).text;
  assert.match(summary, /work@example.test\nAtlas project launch · mira/);
  assert.match(summary, /personal@example.test\nAtlas hiking trip · leo/);
  assert.equal(mail.calls, 3);
  const read = await send(chat, "Read the personal email");
  assert.match(read.messages.at(-1).text, /trail map/);
  assert.doesNotMatch(read.messages.at(-1).text, /checklist/);
  assert.equal(mail.calls, 4);
  output.log("PASS search and read through two independent MCP servers");

  const deny = (await send(chat, "用工作邮箱回复")).approval;
  assert.equal(deny.account, work);
  assert.equal(deny.to, "mira@example.test");
  assert.equal(deny.subject, "Re: Atlas project launch");
  assert.match(deny.body, /Thursday/);
  await assertPrivate(chat);
  const refused = await send(chat, { id: deny.id, result: "deny" });
  assert.match(refused.messages.at(-1).text, /declined/);
  assert.equal(mail.calls, 4);
  assert(!(await (await fetch(remote.origin)).text()).includes(deny.subject));
  const allow = (await send(chat, "Reply from my work mailbox")).approval;
  const sent = await send(chat, { id: allow.id, result: "allow" });
  assert.match(sent.messages.at(-1).text, /Sent from work/);
  assert.equal(mail.calls, 5);
  const outbox = await (await fetch(remote.origin)).text();
  assert.equal(outbox.split(allow.body).length, 2);
  assert(outbox.includes(allow.to) && outbox.includes(allow.subject));
  output.log("PASS approval preview, denial and one approved send to the simulator");

  await fetch(remote.origin + "/cancel", { method: "POST", body: new URLSearchParams({ account: work }), redirect: "manual" });
  const failed = await send(chat, "Search work for Atlas");
  assert.match(failed.messages.at(-1).text, /Reconnect work@example.test/);
  assert.equal((await vault.list(owner)).find(a => a.id === first)?.status, "reconnect");
  assert.equal(await status(first, credential), 403);
  assert.equal(await connect(work, first), first);
  assert.match((await send(chat, "Search work for Atlas")).messages.at(-1).text, /Atlas project launch/);

  await api("disconnect", { id: first });
  assert.equal(await status(first, credential), 403);
  const count = mail.calls;
  const offline = await send(chat, "Search work for Atlas");
  assert.doesNotMatch(offline.messages.at(-1).text, /Atlas project launch/);
  assert.equal(mail.calls, count);
  assert.equal(await connect(work, first), first);
  assert.match((await send(chat, "Search work for Atlas")).messages.at(-1).text, /Atlas project launch/);
  output.log("PASS revocation, reconnect, immediate disconnect and reuse in the same chat");
  await assertPrivate(chat);
  output.log("PASS OAuth tokens and session JWTs absent from API, logs, events, session records and database");
} finally {
  Object.assign(console, output);
  app.server.close();
  remote.server.close();
  await runtime.close();
}
