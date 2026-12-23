import { SqlSessionStore } from "./metadata-sql.ts";
import { identifier, isUniqueViolation, mysqlRows, type MysqlExecutor } from "./sql.ts";

export interface MysqlManagedSessionStoreOptions {
  readonly pool: MysqlExecutor;
  readonly table?: string;
}

export function mysqlManagedSessionsDDL(table = "managed_sessions"): string {
  identifier(table);
  return `CREATE TABLE IF NOT EXISTS ${table} (
    id VARBINARY(128) PRIMARY KEY,
    owner_key VARBINARY(512),
    agent_id VARCHAR(255) NOT NULL,
    agent_version VARCHAR(128),
    environment_id VARCHAR(255) NOT NULL,
    title TEXT,
    metadata JSON,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    archived_at BIGINT,
    deleted_at BIGINT,
    INDEX idx_owner_list (owner_key, deleted_at, created_at DESC, id DESC),
    INDEX idx_list (deleted_at, created_at DESC, id DESC)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;
}

export class MysqlManagedSessionStore extends SqlSessionStore {
  protected readonly tupleCursor = false;
  private readonly pool: MysqlExecutor;
  constructor(options: MysqlManagedSessionStoreOptions) {
    super(options.table ?? "managed_sessions");
    this.pool = options.pool;
  }

  protected read(sql: string, params: unknown[]) { return mysqlRows(this.pool, sql, params); }

  protected async write(sql: string, params: unknown[]) {
    try {
      const [result] = await this.pool.query(sql, params);
      return (result as { affectedRows: number }).affectedRows > 0;
    } catch (error) {
      if (sql.startsWith("INSERT") && isUniqueViolation(error)) return false;
      throw error;
    }
  }
}
