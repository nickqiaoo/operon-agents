import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PgClient, PgPool } from "operon-agents/advanced";
import { z } from "zod";

export const schema = `
CREATE TABLE IF NOT EXISTS mail_connections (
  id text PRIMARY KEY, user_id text NOT NULL, service text NOT NULL, account text NOT NULL,
  status text NOT NULL DEFAULT 'disconnected', sealed bytea,
  UNIQUE (user_id, service, account)
);
CREATE TABLE IF NOT EXISTS mail_authorizations (
  state text PRIMARY KEY, user_id text NOT NULL, browser_hash text NOT NULL,
  verifier text NOT NULL, connection_id text REFERENCES mail_connections(id),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '10 minutes'
);`;

export type Connection = {
  id: string;
  account: string;
  status: "connected" | "reconnect" | "disconnected";
};

export async function loadKey(name: "VAULT_KEY" | "GATEWAY_KEY", directory: string) {
  const configured = process.env[name];
  if (configured !== undefined) {
    const key = Buffer.from(configured, "base64");
    if (key.length !== 32 || configured !== key.toString("base64")) throw new Error(name + " must be 32 bytes encoded as base64");
    return key;
  }
  if (process.env.DATABASE_URL) throw new Error(name + " is required with DATABASE_URL");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, name.toLowerCase());
  try {
    await writeFile(path, randomBytes(32), { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const key = await readFile(path);
  if (key.length !== 32) throw new Error("Invalid local key file for " + name);
  return key;
}

const tokenResponse = z.object({
  access_token: z.string().min(1), refresh_token: z.string().min(1),
  expires_in: z.number().positive(), account: z.string().min(1),
});
type Tokens = { access: string; refresh: string; account: string; refreshAt: number };
type Access = { account: string; token?: string };

function aad(userId: string, id: string) {
  return Buffer.from(JSON.stringify([userId, id]));
}

export class Vault {
  constructor(readonly pool: PgPool, private readonly key: Uint8Array, readonly mailOrigin: string) {}

  async list(userId: string) {
    const { rows } = await this.pool.query(
      "SELECT id,account,status FROM mail_connections WHERE user_id=$1 AND service='mail' ORDER BY account", [userId]);
    return rows as Connection[];
  }

  private async transaction<T>(run: (client: PgClient) => Promise<T>) {
    const client = await this.pool.connect!();
    try {
      await client.query("BEGIN");
      const result = await run(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  private async save(client: PgClient, userId: string, id: string, tokens: Tokens) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(aad(userId, id));
    const encrypted = cipher.update(JSON.stringify(tokens));
    const sealed = Buffer.concat([iv, encrypted, cipher.final(), cipher.getAuthTag()]);
    await client.query("UPDATE mail_connections SET sealed=$3, status='connected' WHERE user_id=$1 AND id=$2",
      [userId, id, sealed]);
  }

  private async lock(client: PgClient, userId: string, id: string) {
    const { rows } = await client.query(
      "SELECT account, status, sealed FROM mail_connections WHERE user_id=$1 AND id=$2 AND service='mail' FOR UPDATE",
      [userId, id]);
    const row = rows[0];
    if (!row || row.status === "disconnected") return;
    const account = String(row.account);
    if (row.status === "reconnect") return { account };
    const sealed = row.sealed as Uint8Array;
    const cipher = createDecipheriv("aes-256-gcm", this.key, sealed.subarray(0, 12));
    cipher.setAAD(aad(userId, id));
    cipher.setAuthTag(sealed.subarray(-16));
    const text = Buffer.concat([cipher.update(sealed.subarray(12, -16)), cipher.final()]);
    const tokens: Tokens = JSON.parse(text.toString());
    if (account !== tokens.account) throw new Error("Mailbox identity mismatch");
    return { account, tokens };
  }

  private async exchange(params: Record<string, string>) {
    const result = await fetch(this.mailOrigin + "/token", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({ client_id: "mcp-gateway", ...params }),
    });
    if (result.status === 401 || (result.status === 400 && (await result.json()).error === "invalid_grant")) return;
    if (!result.ok) throw new Error("Mail token exchange unavailable");
    const parsed = tokenResponse.safeParse(await result.json());
    if (!parsed.success) throw new Error("Invalid token response from mail service");
    const { access_token, refresh_token, expires_in, account } = parsed.data;
    const ttl = expires_in * 1000;
    return { access: access_token, refresh: refresh_token, account, refreshAt: Date.now() + ttl - Math.min(15_000, ttl / 10) };
  }

  async authorize(userId: string, code: string, verifier: string, redirect: string, target: string | null) {
    const tokens = await this.exchange({
      grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirect,
    });
    if (!tokens) return "The authorization code is invalid or expired. Try connecting again.";
    if (target) {
      const current = (await this.list(userId)).find(c => c.id === target);
      if (!current || current.account !== tokens.account) {
        await this.revoke(tokens.refresh);
        return "That is a different mailbox. Reconnect with the original account.";
      }
    }
    const previous = await this.transaction(async client => {
      // A duplicate grant must use the original ID when sealing the new tokens.
      const { rows } = await client.query(`INSERT INTO mail_connections (id,user_id,service,account)
        VALUES ($1,$2,'mail',$3) ON CONFLICT (user_id,service,account)
        DO UPDATE SET account=excluded.account RETURNING id`, [randomUUID(), userId, tokens.account]);
      const id = String(rows[0]!.id);
      const current = await this.lock(client, userId, id);
      await this.save(client, userId, id, tokens);
      return current?.tokens?.refresh;
    });
    if (previous && previous !== tokens.refresh) await this.revoke(previous);
  }

  private async expired(client: PgClient, userId: string, id: string) {
    await client.query("UPDATE mail_connections SET sealed=NULL, status='reconnect' WHERE user_id=$1 AND id=$2", [userId, id]);
  }

  async access(userId: string, id: string, rejectedToken?: string): Promise<Access | undefined> {
    return this.transaction(async client => {
      const row = await this.lock(client, userId, id);
      if (!row) return;
      const { account, tokens } = row;
      if (!tokens) return { account };
      // Hold the row through rotation. Another replica may already have replaced the rejected token.
      if (tokens.refreshAt > Date.now() && tokens.access !== rejectedToken) return { account, token: tokens.access };
      const next = await this.exchange({ grant_type: "refresh_token", refresh_token: tokens.refresh });
      if (!next || next.account !== account) {
        await this.expired(client, userId, id);
        return { account };
      }
      await this.save(client, userId, id, next);
      return { account, token: next.access };
    });
  }

  async reject(userId: string, id: string, token: string) {
    const refresh = await this.transaction(async client => {
      const row = await this.lock(client, userId, id);
      if (row?.tokens?.access !== token) return;
      await this.expired(client, userId, id);
      return row.tokens.refresh;
    });
    if (refresh) await this.revoke(refresh);
  }

  private async revoke(token: string) {
    try {
      const response = await fetch(this.mailOrigin + "/revoke", {
        method: "POST", redirect: "error", body: new URLSearchParams({ token }), signal: AbortSignal.timeout(3000),
      });
      await response.body?.cancel();
    } catch { /* Disconnection does not depend on the mail service being reachable. */ }
  }

  async disconnect(userId: string, id: string) {
    const row = await this.transaction(async client => {
      const current = await this.lock(client, userId, id);
      if (current) await client.query(
        "UPDATE mail_connections SET sealed=NULL, status='disconnected' WHERE user_id=$1 AND id=$2", [userId, id]);
      return current;
    });
    if (row?.tokens) await this.revoke(row.tokens.refresh);
    return !!row;
  }
}
