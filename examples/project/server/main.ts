import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { schema } from "./data.ts";
import { database } from "./database.ts";
import { service, usersSchema } from "./service.ts";

const root = new URL("../.data/", import.meta.url).pathname;
const port = Number(process.env.PORT ?? 5262);
const model = process.env.PROJECT_MODEL || undefined;
if (model && !process.env.PROJECT_USERS) throw new Error("Set PROJECT_USERS before enabling a real model");
const users = usersSchema.parse(JSON.parse(process.env.PROJECT_USERS || '[{"userId":"demo","token":"demo"}]'));
await mkdir(root, { recursive: true, mode: 0o700 });
const pool = await database(schema, process.env.DATABASE_URL, join(root, "database"));
const project = await service(pool, users, model);
const server = serve({ fetch: project.app.fetch, port, hostname: "127.0.0.1" }, () => {
  console.info("Project listening at http://127.0.0.1:" + port);
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    server.close();
    await project.close();
    await pool.end?.();
    process.exit(0);
  });
}
