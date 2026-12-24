import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { z } from "zod";
import { database } from "./database.ts";
import { Gateway } from "./gateway.ts";
import { MockMail } from "./mock-mail.ts";
import { service } from "./service.ts";
import { loadKey, schema, Vault } from "./vault.ts";

const port = Number(process.env.PORT ?? 5281);
const mailPort = Number(process.env.MAIL_PORT ?? 5282);
const hostname = "127.0.0.1";
const origin = "http://" + hostname + ":" + port;
const mailOrigin = "http://" + hostname + ":" + mailPort;
const userIdsByToken = new Map<string, string>();
if (process.env.GATEWAY_TOKENS) {
  const tokens = z.record(z.string().min(1), z.string().min(12)).parse(JSON.parse(process.env.GATEWAY_TOKENS));
  for (const [userId, token] of Object.entries(tokens)) {
    if (userIdsByToken.has(token)) throw new Error("Tokens must be unique.");
    userIdsByToken.set(token, userId);
  }
} else {
  const token = randomBytes(24).toString("base64url");
  userIdsByToken.set(token, "local");
  console.log("Local sign-in token", token);
}

const directory = ".gateway-data";
const vaultKey = await loadKey("VAULT_KEY", directory);
const gatewayKey = await loadKey("GATEWAY_KEY", directory);
const pool = await database(schema, process.env.DATABASE_URL, join(directory, "postgres"));
const vault = new Vault(pool, vaultKey, mailOrigin);
const gateway = new Gateway(vault, gatewayKey, origin);
const mail = new MockMail(origin + "/oauth/callback");
const upstream = serve({ hostname, port: mailPort, fetch: mail.app.fetch });
const runtime = await service(gateway, userIdsByToken);
const server = serve({ hostname, port, fetch: runtime.app.fetch });
console.log("MCP Gateway", origin, "· Local mail simulator", mailOrigin);

async function shutdown() {
  for (const listener of [server, upstream]) {
    listener.close();
    if ("closeAllConnections" in listener) listener.closeAllConnections();
  }
  await runtime.close();
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
