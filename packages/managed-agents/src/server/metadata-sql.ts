import { sessionPage, type ManagedSessionMetadata, type ManagedSessionStore, type SessionListQuery, type SessionPatch, type SessionScope } from "./metadata.ts";
import { identifier, decodeJson, type SqlRow } from "./sql.ts";

const columns = "id, owner_key, agent_id, agent_version, environment_id, title, metadata, created_at, updated_at, archived_at, deleted_at";

function decode(row: SqlRow): ManagedSessionMetadata {
  return {
    sessionId: String(row.id),
    agent: { id: String(row.agent_id), ...(row.agent_version != null ? { version: String(row.agent_version) } : {}) },
    environment: { id: String(row.environment_id) },
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
    ...(row.owner_key != null ? { ownerKey: String(row.owner_key) } : {}),
    ...(row.title != null ? { title: String(row.title) } : {}),
    ...(row.metadata != null ? { metadata: decodeJson(row.metadata) } : {}),
    ...(row.archived_at != null ? { archivedAt: Number(row.archived_at) } : {}),
    ...(row.deleted_at != null ? { deletedAt: Number(row.deleted_at) } : {}),
  };
}

function where(scope: SessionScope & { includeDeleted?: boolean }, args: unknown[]) {
  const filters: string[] = [];
  if (!scope.includeDeleted) filters.push("deleted_at IS NULL");
  if (scope.ownerKey !== undefined) {
    filters.push("owner_key = ?");
    args.push(scope.ownerKey);
  }
  return filters;
}

export abstract class SqlSessionStore implements ManagedSessionStore {
  readonly distributed = true;
  protected readonly table: string;
  protected constructor(table: string) { this.table = identifier(table); }
  protected abstract readonly tupleCursor: boolean;
  protected abstract read(sql: string, values: unknown[]): Promise<SqlRow[]>;
  protected abstract write(sql: string, values: unknown[]): Promise<boolean>;

  async create(m: ManagedSessionMetadata) {
    return this.write(`INSERT INTO ${this.table} (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
      m.sessionId, m.ownerKey ?? null, m.agent.id, m.agent.version ?? null, m.environment.id, m.title ?? null,
      m.metadata === undefined ? null : JSON.stringify(m.metadata), m.createdAt, m.updatedAt, m.archivedAt ?? null, m.deletedAt ?? null,
    ]);
  }

  async list(query: SessionListQuery) {
    const { order, cursor, limit } = query;
    const args: unknown[] = [];
    const filters = where({ ownerKey: query.ownerKey }, args);
    const dir = order === "asc" ? "ASC" : "DESC";
    if (cursor) {
      const op = order === "asc" ? ">" : "<";
      if (this.tupleCursor) {
        filters.push(`(created_at, id) ${op} (?, ?)`);
        args.push(cursor.createdAt, cursor.sessionId);
      } else {
        filters.push(`(created_at ${op} ? OR (created_at = ? AND id ${op} ?))`);
        args.push(cursor.createdAt, cursor.createdAt, cursor.sessionId);
      }
    }
    const rows = await this.read(`SELECT ${columns} FROM ${this.table} WHERE ${filters.join(" AND ")}
      ORDER BY created_at ${dir}, id ${dir} LIMIT ?`, [...args, limit + 1]);
    return sessionPage(rows.map(decode), limit);
  }

  async get(id: string, scope: SessionScope & { includeDeleted?: boolean } = {}) {
    const args: unknown[] = [id];
    const filters = ["id = ?", ...where(scope, args)];
    const rows = await this.read(`SELECT ${columns} FROM ${this.table} WHERE ${filters.join(" AND ")}`, args);
    return rows[0] && decode(rows[0]);
  }

  private change(id: string, fields: string[], values: unknown[], scope?: SessionScope, extra?: string) {
    const args = [...values, id];
    const filters = ["id = ?", ...where({ ownerKey: scope?.ownerKey }, args)];
    if (extra) filters.push(extra);
    return this.write(`UPDATE ${this.table} SET ${fields.join(", ")} WHERE ${filters.join(" AND ")}`, args);
  }

  async update(id: string, patch: SessionPatch, scope?: SessionScope) {
    const fields = ["updated_at = ?"];
    const values: unknown[] = [Date.now()];
    if (patch.title !== undefined) { fields.push("title = ?"); values.push(patch.title); }
    if (patch.metadata !== undefined) { fields.push("metadata = ?"); values.push(JSON.stringify(patch.metadata)); }
    await this.change(id, fields, values, scope);
  }

  async archive(id: string, scope?: SessionScope) {
    const now = Date.now();
    await this.change(id, ["archived_at = ?", "updated_at = ?"], [now, now], scope, "archived_at IS NULL");
  }

  markDeleted(id: string, scope?: SessionScope) {
    return this.change(id, ["deleted_at = ?"], [Date.now()], scope);
  }

  async purge(id: string) {
    await this.write(`DELETE FROM ${this.table} WHERE id = ? AND deleted_at IS NOT NULL`, [id]);
  }
}
