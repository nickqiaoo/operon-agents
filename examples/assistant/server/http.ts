import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { ManagedServerError } from "operon-managed-agents/server";
import type { EventBroadcaster } from "operon-managed-agents/server";
import { profile } from "./bots.ts";
import type { Bot, Bots } from "./bots.ts";

const text = z.string().trim().min(1).max(16_000);
const key = z.string().uuid();

export async function http(bots: Bots, broadcaster: EventBroadcaster, userIdsByToken: ReadonlyMap<string, string>) {
  const app = new Hono<{ Variables: { userId: string; bot: Bot } }>();
  const web = new URL("../web/", import.meta.url);
  const bundle = await build({ entryPoints: [new URL("app.ts", web).pathname], write: false, bundle: true, format: "esm" });
  app.get("/", async c => c.html(await readFile(new URL("index.html", web), "utf8")));
  app.get("/app.js", c => c.body(bundle.outputFiles[0]!.text, 200, { "Content-Type": "text/javascript" }));
  app.get("/style.css", async c => c.body(await readFile(new URL("style.css", web), "utf8"), 200, { "Content-Type": "text/css" }));
  app.onError((error, c) => {
    if (error instanceof z.ZodError || error instanceof SyntaxError) return c.json({ error: "Invalid request." }, 400);
    if (error instanceof ManagedServerError) return c.json({ error: error.message }, error.status as 400 | 401 | 404 | 409);
    console.error("Assistant API error", error.name);
    return c.json({ error: "Could not complete the request." }, 500);
  });
  app.use("/api/*", bodyLimit({ maxSize: 128 * 1024 }));
  app.use("/api/*", async (c, next) => {
    const token = c.req.header("authorization")?.match(/^Bearer (.+)$/)?.[1];
    const userId = token && userIdsByToken.get(token);
    if (!userId) return c.json({ error: "Enter a valid assistant token." }, 401);
    c.set("userId", userId);
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.get("/api/bots", async c => c.json((await bots.db.query(
    "SELECT id,name FROM assistants WHERE user_id=$1 ORDER BY created_at", [c.var.userId])).rows));
  app.post("/api/bots", async c => c.json({ id: await bots.create(c.var.userId, profile.parse(await c.req.json())) }));
  const scope = new Hono<{ Variables: { userId: string; bot: Bot } }>();
  scope.use("*", async (c, next) => {
    const bot = await bots.find(c.var.userId, c.req.param("id")!);
    if (!bot) return c.json({ error: "Assistant not found." }, 404);
    c.set("bot", bot);
    await next();
    if (c.req.method === "POST") bots.changes.emit(bot.id);
  });
  scope.get("/", async c => c.json(await bots.snapshot(c.var.userId, c.var.bot)));
  scope.get("/stream", c => streamSSE(c, async stream => {
    const id = c.var.bot.id;
    const changed = () => { void stream.writeSSE({ data: "changed" }).catch(() => stream.abort()); };
    const off = broadcaster.subscribe(id, event => {
      if (event.type.startsWith("session.") || event.type === "agent.custom_tool_use" ||
        (event.type === "agent.tool_use" && event.evaluated_permission === "ask")) changed();
    });
    bots.changes.on(id, changed);
    const disconnect = new Promise<void>(resolve => stream.onAbort(resolve));
    const heartbeat = setInterval(() => { void stream.write(": keepalive\n\n"); }, 15_000);
    try {
      await stream.writeSSE({ data: "ready" });
      await disconnect;
    } finally {
      clearInterval(heartbeat);
      bots.changes.off(id, changed);
      off();
    }
  }));
  scope.post("/message", async c => {
    const body = z.strictObject({ text, key, mode: z.enum(["steer", "follow_up"]).optional() }).parse(await c.req.json());
    const result = await bots.service.asUser(c.var.userId).sendEvents(c.var.bot.id,
      { events: [{ type: "user.message", mode: body.mode, content: [{ type: "text", text: body.text }] }] }, body.key);
    console.info("User input", c.var.bot.id, result.data[0]!.id);
    return c.json({ id: result.data[0]!.id });
  });
  scope.post("/stop", async c => {
    await bots.service.asUser(c.var.userId).sendEvents(c.var.bot.id, { events: [{ type: "user.interrupt" }] });
    return c.json({ ok: true });
  });
  scope.post("/tasks/:task/stop", async c => c.json({
    ok: await bots.service.asUser(c.var.userId).stopTask(c.var.bot.id, c.req.param("task")),
  }));
  scope.post("/respond", async c => {
    const input = z.strictObject({ target: text, answer: text, key }).parse(await c.req.json());
    const request = (await bots.snapshot(c.var.userId, c.var.bot)).approvals.find(a => a.id === input.target);
    if (!request) return c.json({ error: "No pending request." }, 409);
    const event = request.questions
      ? { type: "user.custom_tool_result" as const, custom_tool_use_id: input.target, content: [{ type: "text" as const, text: input.answer }] }
      : { type: "user.tool_confirmation" as const, tool_use_id: input.target, result: z.enum(["allow", "deny"]).parse(input.answer) };
    await bots.service.asUser(c.var.userId).sendEvents(c.var.bot.id, { events: [event] }, input.key);
    return c.json({ ok: true });
  });
  app.route("/api/bots/:id", scope);
  return app;
}
