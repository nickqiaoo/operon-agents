import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { SignJWT, jwtVerify } from "jose";
import { z } from "zod";
import type { Vault } from "./vault.ts";

const audience = "mcp-gateway";
const claims = z.object({
  ownerKey: z.string().min(1), sessionId: z.string().min(1), connections: z.array(z.string()),
});
const protocolHeaders = ["content-type", "mcp-session-id", "mcp-protocol-version"];

function forward(source: Headers, names: string[]) {
  const headers = new Headers();
  const local = source.get("connection")?.toLowerCase().split(",").map(name => name.trim());
  for (const name of names) {
    const value = source.get(name);
    if (value !== null && !local?.includes(name)) headers.set(name, value);
  }
  return headers;
}

function reconnect(account: string, body?: ArrayBuffer) {
  if (body) {
    try {
      const request = JSON.parse(new TextDecoder().decode(body));
      if (request.method === "tools/call" && ["string", "number"].includes(typeof request.id)) {
        const text = "Reconnect " + account + " in the Accounts panel, then try again.";
        return Response.json({
          jsonrpc: "2.0", id: request.id, result: { isError: true, content: [{ type: "text", text }] },
        });
      }
    } catch { /* Only a tool call gets an MCP error. */ }
  }
  return new Response("Reconnect this mailbox.", { status: 403 });
}

export class Gateway {
  readonly app = new Hono();

  constructor(readonly vault: Vault, private readonly key: Uint8Array, readonly origin: string) {
    this.app.on(["GET", "POST", "DELETE"], "/mcp/:id", c => this.proxy(c.req.raw, c.req.param("id")));
  }

  async sign(ownerKey: string, sessionId: string, connections: string[]) {
    return new SignJWT({ ownerKey, sessionId, connections }).setProtectedHeader({ alg: "HS256" })
      .setAudience(audience).setIssuedAt().setJti(randomUUID()).setExpirationTime("10m").sign(this.key);
  }

  private async proxy(request: Request, id: string) {
    const bearer = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
    const verified = bearer && await jwtVerify(bearer, this.key, {
      algorithms: ["HS256"], audience, requiredClaims: ["exp"],
    }).catch(() => undefined);
    const parsed = claims.safeParse(verified && verified.payload);
    if (!parsed.success) return new Response("Invalid session credential", { status: 401 });
    const { ownerKey, connections } = parsed.data;
    if (!connections.includes(id)) return new Response("Forbidden", { status: 403 });

    const { method, signal } = request;
    const body = method === "POST" ? await request.arrayBuffer() : undefined;
    const params = [...request.headers.keys()].filter(name => name.startsWith("mcp-param-"));
    const headers = forward(request.headers, [
      ...protocolHeaders, "accept", "last-event-id", "mcp-method", "mcp-name", ...params,
    ]);
    let rejected: string | undefined;
    for (;;) {
      const access = await this.vault.access(ownerKey, id, rejected);
      if (!access) return new Response("Forbidden", { status: 403 });
      if (!access.token) return reconnect(access.account, body);
      headers.set("authorization", "Bearer " + access.token);
      const response = await fetch(this.vault.mailOrigin + "/mcp", {
        method, headers, body, signal, redirect: "manual",
      });
      if (response.status === 401) {
        await response.body?.cancel();
        if (rejected) {
          await this.vault.reject(ownerKey, id, access.token);
          return reconnect(access.account, body);
        }
        rejected = access.token;
        continue;
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        return new Response("Unexpected mail service redirect", { status: 502 });
      }
      return new Response(response.body, {
        status: response.status, headers: forward(response.headers, [...protocolHeaders, "allow", "cache-control", "retry-after"]),
      });
    }
  }
}
