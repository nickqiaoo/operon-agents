/** Structural subset of mysql2/promise. Transactions always run on a pinned connection. */
export interface MysqlExecutor {
  query(sql: string, values?: unknown[]): Promise<[unknown, unknown]>;
}
export interface MysqlConnection extends MysqlExecutor {
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  release(): void;
}
export interface MysqlPool extends MysqlExecutor {
  getConnection(): Promise<MysqlConnection>;
}

export type SqlRow = Record<string, unknown>;

export function identifier(value: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(value)) throw new Error("Invalid SQL table name");
  return value;
}

export function pgParams(sql: string): string {
  let n = 0;
  return sql.replaceAll("?", () => "$" + ++n);
}

export async function mysqlRows(db: MysqlExecutor, sql: string, params: unknown[] = []): Promise<SqlRow[]> {
  const [rows] = await db.query(sql, params);
  return rows as SqlRow[];
}

/** A JSON column's value: some drivers hand it over parsed, others as text. */
export function decodeJson<T = SqlRow>(value: unknown): T {
  return (typeof value === "string" ? JSON.parse(value) : value) as T;
}

/** The write lost a uniqueness race: 23505 is PostgreSQL's, ER_DUP_ENTRY MySQL's. */
export function isUniqueViolation(error: unknown): boolean {
  const code = (error as { readonly code?: unknown } | null)?.code;
  return code === "23505" || code === "ER_DUP_ENTRY";
}
