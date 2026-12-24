import { randomBytes } from "node:crypto";
import { serve } from "@hono/node-server";
import { createModelManager } from "operon-agents";
import { z } from "zod";
import { schema } from "./bots.ts";
import { database } from "./database.ts";
import { service } from "./service.ts";

const port = Number(process.env.PORT ?? "5271");
const tokens = process.env.ASSISTANT_TOKENS;
const owners = new Map<string, string>();
if (tokens) {
  const accounts = z.record(z.string().min(1), z.string().min(12)).parse(JSON.parse(tokens));
  for (const [owner, token] of Object.entries(accounts)) {
    if (owners.has(token)) throw new Error("Tokens must be unique.");
    owners.set(token, owner);
  }
} else {
  const token = randomBytes(24).toString("base64url");
  owners.set(token, "local");
  console.log("Local sign-in token", token);
}

function selectedModel() {
  const model = process.env.ASSISTANT_MODEL;
  if (!model) return;
  if (!process.env.ASSISTANT_MODEL_KEY) throw new Error("Set ASSISTANT_MODEL_KEY for an external model.");
  const modelManager = createModelManager();
  modelManager.register({ id: model.split("/")[0]!, apiKey: process.env.ASSISTANT_MODEL_KEY });
  return { modelManager, model };
}

const pool = await database(schema, process.env.DATABASE_URL, "./.assistant-data");
const assistant = await service(pool, owners, selectedModel());
const server = serve({ hostname: "127.0.0.1", port, fetch: assistant.app.fetch });
console.log("Assistant listening on http://127.0.0.1:" + port);
async function shutdown() {
  server.close();
  if ("closeAllConnections" in server) server.closeAllConnections();
  await assistant.close();
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
