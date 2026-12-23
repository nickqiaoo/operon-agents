import type { PgExecutor } from "operon-agents/advanced";
import { SqlSessionStore } from "./metadata-sql.ts";
import { identifier, pgParams } from "./sql.ts";

export interface PgManagedSessionStoreOptions {
  readonly pool: PgExecutor;
  readonly table?: string;
}

export function managedSessionsDDL(table = "managed_sessions"): string {
  identifier(table);
  return `
CREATE TABLE IF NOT EXISTS ${table} (
  id TEXT COLLATE "C" PRIMARY KEY,
  owner_key TEXT COLLATE "C",
  agent_id TEXT NOT NULL,
  agent_version TEXT,
  environment_id TEXT NOT NULL,
  title TEXT,
  metadata JSONB,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  archived_at BIGINT,
  deleted_at BIGINT
);
CREATE INDEX IF NOT EXISTS ${table}_owner_list ON ${table} (owner_key, created_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS ${table}_list ON ${table} (created_at DESC, id DESC) WHERE deleted_at IS NULL;
`;
}

export class PgManagedSessionStore extends SqlSessionStore {
  protected readonly tupleCursor = true;
  private readonly pool: PgExecutor;
  constructor(options: PgManagedSessionStoreOptions) {
    super(options.table ?? "managed_sessions");
    this.pool = options.pool;
  }

  protected async read(sql: string, params: unknown[]) {
    return (await this.pool.query(pgParams(sql), params)).rows;
  }

  protected async write(sql: string, params: unknown[]) {
    const conflict = sql.startsWith("INSERT") ? " ON CONFLICT (id) DO NOTHING" : "";
    return (await this.read(sql + conflict + " RETURNING id", params)).length > 0;
  }
}
