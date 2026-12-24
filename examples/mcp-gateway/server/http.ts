import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { ManagedServerError } from "operon-managed-agents/server";
import type { SessionService } from "operon-managed-agents/server";
import { z } from "zod";
import { preview } from "./agents.ts";
import type { Gateway } from "./gateway.ts";
import { oauth } from "./oauth.ts";

const message = z.strictObject({ text: z.string().trim().min(1).max(16_000) });
const decision = z.strictObject({ id: z.string(), result: z.enum(["allow", "deny"]) });

async function chat(sessions: SessionService, id: string) {
  const session = await sessions.retrieve(id);
  const batch = await sessions.listEvents(id, { order: "desc", limit: 100 });
  const messages = [];
  let approval;
  let error;
  for (const event of [...batch.data].reverse()) {
    switch (event.type) {
      case "user.message":
      case "agent.message":
        messages.push({
          role: event.type === "user.message" ? "user" : "assistant",
          text: event.content.map(part => part.text).join("\n"),
        });
        break;
      case "agent.tool_use":
        if (event.evaluated_permission === "ask") approval = { id: event.id, ...preview.parse(event.input) };
        break;
      case "user.tool_confirmation":
      case "agent.tool_result":
        if (event.tool_use_id === approval?.id) approval = undefined;
        break;
      case "session.status_running":
        error = undefined;
        break;
      case "session.status_idle":
        if (event.stop_reason.type === "end_turn") {
          approval = undefined;
          if (event.stop_reason.outcome === "failed") error = "Could not complete this request. Try again.";
        }
        break;
    }
  }
  return { messages, approval, busy: session.status === "running" || session.status === "rescheduling", error };
}

export async function http(gateway: Gateway, sessions: SessionService, userIdsByToken: ReadonlyMap<string, string>) {
  const app = new Hono<{ Variables: { userId: string } }>();
  const web = new URL("../web/", import.meta.url);
  const bundle = await build({ entryPoints: [new URL("app.ts", web).pathname], write: false, bundle: true, format: "esm" });
  app.get("/", async c => c.html(await readFile(new URL("index.html", web), "utf8")));
  app.get("/app.js", c => c.body(bundle.outputFiles[0]!.text, 200, { "Content-Type": "text/javascript" }));
  app.get("/style.css", async c => c.body(await readFile(new URL("style.css", web), "utf8"), 200, { "Content-Type": "text/css" }));
  app.onError((error, c) => {
    if (error instanceof z.ZodError || error instanceof SyntaxError) return c.json({ error: "Invalid request." }, 400);
    if (error instanceof ManagedServerError) return c.json({ error: "Chat unavailable." }, error.status as 400 | 404 | 409);
    return c.json({ error: "Service unavailable." }, 502);
  });
  app.route("/", gateway.app);
  app.use("/api/*", bodyLimit({ maxSize: 128 * 1024 }));
  app.use("/api/*", async (c, next) => {
    const token = c.req.header("authorization")?.match(/^Bearer (.+)$/)?.[1];
    const userId = token && userIdsByToken.get(token);
    if (!userId) return c.json({ error: "Enter a valid sign-in token." }, 401);
    c.set("userId", userId);
    c.header("Cache-Control", "no-store");
    await next();
  });
  const vault = gateway.vault;
  app.route("/", oauth(vault, gateway.origin));
  app.get("/api/home", async c => {
    const accounts = await vault.list(c.var.userId);
    const { data } = await sessions.asUser(c.var.userId).list({ limit: 100 });
    const chats = data.map(({ id, title }) => ({ id, title: title ?? "New chat" }));
    return c.json({ accounts, chats, mailOrigin: vault.mailOrigin });
  });
  app.post("/api/chats", async c => {
    z.strictObject({}).parse(await c.req.json());
    const accounts = await vault.list(c.var.userId);
    const connections = accounts.filter(a => a.status === "connected").map(a => a.id);
    if (!connections.length) return c.json({ error: "Connect a mailbox first." }, 409);
    const { id } = await sessions.asUser(c.var.userId).create({ agent: "mail", environment_id: "mail", metadata: { connections } });
    return c.json({ id });
  });
  app.get("/api/chats/:id", async c => c.json(await chat(sessions.asUser(c.var.userId), c.req.param("id"))));
  app.post("/api/chats/:id/message", async c => {
    const { text } = message.parse(await c.req.json());
    const account = sessions.asUser(c.var.userId);
    const id = c.req.param("id");
    if (!(await account.retrieve(id)).title) await account.update(id, { title: text.slice(0, 64) });
    await account.sendEvents(id, { events: [{ type: "user.message", content: [{ type: "text", text }] }] });
    return c.json({ ok: true });
  });
  app.post("/api/chats/:id/respond", async c => {
    const { id, result } = decision.parse(await c.req.json());
    const account = sessions.asUser(c.var.userId);
    const session = c.req.param("id");
    if ((await chat(account, session)).approval?.id !== id) return c.json({ error: "No pending request." }, 409);
    await account.sendEvents(session, { events: [{ type: "user.tool_confirmation", tool_use_id: id, result }] });
    return c.json({ ok: true });
  });
  return app;
}
