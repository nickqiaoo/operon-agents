import { PGlite } from "@electric-sql/pglite";
import { Pool } from "pg";
import type { PgClient, PgPool } from "operon-agents/advanced";
import { managedSessionsDDL, sessionWorkTableDDL } from "operon-managed-agents/server";

// The embedded engine has one connection. Pin it until release(), including
// between BEGIN and COMMIT when the repository performs a multi-statement write.
class EmbeddedPool implements PgPool {
  private available = Promise.resolve();

  constructor(private readonly db: PGlite) { }

  async connect(): Promise<PgClient> {
    const ready = this.available;
    let release!: () => void;
    this.available = new Promise<void>(resolve => { release = resolve; });
    await ready;
    return {
      query: async (sql, params) => this.db.query<Record<string, unknown>>(sql, params && [...params]),
      release,
    };
  }

  async query(sql: string, params?: readonly unknown[]) {
    const client = await this.connect();
    try { return await client.query(sql, params); }
    finally { client.release(); }
  }

  async end() {
    await this.available;
    await this.db.close();
  }
}

export async function database(ddl: string, url?: string, directory?: string): Promise<PgPool> {
  const schema = [managedSessionsDDL(), sessionWorkTableDDL(), ddl].join("\n");
  if (url) {
    const pool = new Pool({ connectionString: url });
    await pool.query(schema);
    return pool;
  }
  const db = new PGlite(directory);
  await db.exec(schema);
  return new EmbeddedPool(db);
}
