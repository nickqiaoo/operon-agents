import { createHash, randomBytes } from "node:crypto";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import type { Vault } from "./vault.ts";

const nonce = () => randomBytes(32).toString("base64url");
const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
const callback = "/oauth/callback";

export function oauth(vault: Vault, origin: string) {
  const app = new Hono<{ Variables: { owner: string } }>();
  const redirect = origin + callback;
  app.post("/api/connect", async c => {
    const owner = c.var.owner;
    const { id } = z.strictObject({ id: z.uuid().optional() }).parse(await c.req.json());
    if (id && !(await vault.list(owner)).some(account => account.id === id)) {
      return c.json({ error: "Unknown connection." }, 403);
    }
    const state = nonce();
    const browser = nonce();
    const verifier = nonce();
    await vault.pool.query("DELETE FROM mail_authorizations WHERE expires_at <= now()");
    await vault.pool.query(`INSERT INTO mail_authorizations (state,owner_key,browser_hash,verifier,connection_id)
      VALUES ($1,$2,$3,$4,$5)`, [state, owner, digest(browser), verifier, id ?? null]);
    setCookie(c, "mail_" + state, browser, {
      httpOnly: true, secure: origin.startsWith("https:"), sameSite: "Lax", maxAge: 600, path: callback,
    });
    const url = new URL("/authorize", vault.mailOrigin);
    url.search = new URLSearchParams({
      response_type: "code", client_id: "mcp-gateway", redirect_uri: redirect, state,
      code_challenge: digest(verifier), code_challenge_method: "S256",
    }).toString();
    return c.json({ url: url.href });
  });

  app.get(callback, async c => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    const { state, code } = c.req.query();
    const invalid = "/?error=" + encodeURIComponent("Invalid or expired authorization. Start again in the same browser.");
    if (!state || !/^[\w-]{43}$/.test(state)) return c.redirect(invalid, 303);
    const browser = getCookie(c, "mail_" + state);
    if (!browser) return c.redirect(invalid, 303);
    deleteCookie(c, "mail_" + state, { path: callback });
    const { rows } = await vault.pool.query(`DELETE FROM mail_authorizations
      WHERE state=$1 AND browser_hash=$2 AND expires_at > now()
      RETURNING owner_key, verifier, connection_id`, [state, digest(browser)]);
    const flow = rows[0];
    if (!flow || !code) return c.redirect(invalid, 303);
    try {
      const error = await vault.authorize(String(flow.owner_key), code, String(flow.verifier), redirect, flow.connection_id as string | null);
      return c.redirect(error ? "/?error=" + encodeURIComponent(error) : "/", 303);
    } catch {
      return c.redirect("/?error=" + encodeURIComponent("Could not connect the mailbox. Try again."), 303);
    }
  });

  app.post("/api/disconnect", async c => {
    const { id } = z.strictObject({ id: z.uuid() }).parse(await c.req.json());
    if (!await vault.disconnect(c.var.owner, id)) return c.json({ error: "Unknown connection." }, 403);
    return c.json({ ok: true });
  });
  return app;
}
