import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { ManagedServerError, ManagedUnauthorizedError } from "operon-managed-agents/server";
import type { EventBroadcaster } from "operon-managed-agents/server";
import { z } from "zod";
import { startSchema } from "./agents.ts";
import { changesOverview, overview } from "./overview.ts";
import type { Account } from "./data.ts";
import { Threads } from "./threads.ts";

const text = z.string().trim().min(1).max(32_000);
const id = z.string().uuid();
const brief = z.strictObject({
  name: z.string().trim().min(1).max(100), goal: z.string().max(8_000), rules: z.string().max(8_000),
});
const actions = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("archive") }),
  z.strictObject({ action: z.literal("start"), ...startSchema.shape, key: id }),
  z.strictObject({ action: z.literal("chat"), thread: id.nullable(), text, key: id, mode: z.enum(["steer", "follow_up"]).optional() }),
  z.strictObject({ action: z.literal("stop"), thread: id.nullable(), key: id }),
  z.strictObject({ action: z.literal("approve"), thread: id, target: text, allow: z.boolean(), key: id }),
]);

export async function http(accounts: ReadonlyMap<string, Account>, broadcaster: EventBroadcaster, demo: boolean) {
  const app = new Hono<{ Variables: { account: Account } }>();
  const web = new URL("../web/", import.meta.url);
  const bundle = await build({ entryPoints: [new URL("app.ts", web).pathname], write: false, bundle: true, format: "esm" });
  const page = await readFile(new URL("index.html", web), "utf8");
  const style = await readFile(new URL("style.css", web), "utf8");
  app.get("/", c => c.html(page));
  app.get("/app.js", c => c.body(bundle.outputFiles[0]!.text, 200, { "Content-Type": "text/javascript" }));
  app.get("/style.css", c => c.body(style, 200, { "Content-Type": "text/css" }));

  app.onError((e, c) => {
    if (e instanceof z.ZodError) return c.json({ error: "Invalid request" }, 400);
    if (e instanceof ManagedServerError) {
      return c.json({ error: e.message }, e.status as 400 | 401 | 404 | 409);
    }
    console.error("Project API failed", e.name);
    return c.json({ error: "Request failed. Please try again." }, 500);
  });
  app.use("/api/*", bodyLimit({ maxSize: 256 * 1024 }));
  app.use("/api/*", async (c, next) => {
    const bearer = c.req.header("authorization")?.match(/^Bearer (.+)$/)?.[1];
    const account = bearer && accounts.get(bearer);
    if (!account) throw new ManagedUnauthorizedError("Enter a valid project token");
    c.set("account", account);
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.get("/api/projects", async c => c.json({ projects: await c.var.account.list(), userId: c.var.account.userId, demo }));
  app.post("/api/projects", async c => c.json(await c.var.account.create(brief.parse(await c.req.json()))));
  app.get("/api/projects/:id", async c => {
    const account = c.var.account;
    return c.json(await overview(account, await account.project(c.req.param("id"))));
  });
  app.post("/api/projects/:id", async c => {
    const account = c.var.account;
    const project = await account.project(c.req.param("id"));
    const threads = new Threads(account, project.id);
    const input = actions.parse(await c.req.json());
    switch (input.action) {
      case "archive":
        await threads.archive();
        return c.json({ archived: true });
      case "start": return c.json(await threads.start(input, "user:" + input.key, true));
      case "chat": return c.json(await threads.chat(input.thread, input.text, "user:" + input.key, input.mode));
      case "stop": return c.json(await threads.control(input.thread, { type: "user.interrupt" }, "user:" + input.key));
      case "approve": return c.json(await threads.control(input.thread, {
        type: "user.tool_confirmation", tool_use_id: input.target, result: input.allow ? "allow" : "deny",
      }, "user:" + input.key));
    }
  });

  app.get("/api/projects/:id/live", async c => {
    const account = c.var.account;
    const project = await account.project(c.req.param("id"));
    const threads = new Threads(account, project.id);
    return streamSSE(c, async stream => {
      const subscriptions = new Map<string, () => void>();
      let dirty = true;
      let wake: (() => void) | undefined;
      const notify = () => { dirty = true; wake?.(); };
      const subscribe = (session: string) => {
        if (subscriptions.has(session)) return;
        subscriptions.set(session, broadcaster.subscribe(session, event => {
          if (changesOverview(event)) notify();
        }));
      };
      account.updates.on(project.id, notify);
      stream.onAbort(notify);
      try {
        subscribe(project.main_id);
        while (!stream.aborted) {
          if (dirty) {
            dirty = false;
            for (const thread of await threads.list()) if (thread.session_id) subscribe(thread.session_id);
            // The client fills in a snapshot only after the subscriptions exist.
            await stream.writeSSE({ data: "refresh" });
          } else {
            await stream.write(": heartbeat\n\n");
          }
          if (!dirty && !stream.aborted) await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 15_000);
            wake = () => { clearTimeout(timer); resolve(); };
          });
          await stream.sleep(50);
        }
      } finally {
        account.updates.off(project.id, notify);
        for (const unsubscribe of subscriptions.values()) unsubscribe();
      }
    });
  });
  return app;
}
