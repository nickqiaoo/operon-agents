import type { SubagentCompletion } from "operon-agents";
import { doneId } from "./internal-events.ts";
import type { ManagedTask, ManagedTaskLimits, ManagedTaskSummary, ManagedTaskStore } from "./tasks.ts";
import { identifier, isUniqueViolation, decodeJson } from "./sql.ts";
import type { SqlRow } from "./sql.ts";
import { WorkLeaseLostError } from "./work.ts";

export function taskTable(work: string) {
  return identifier(work === "managed_session_work" ? "managed_tasks" : work + "_tasks");
}

export function tasksDDL(work: string, mysql: boolean): string[] {
  const table = taskTable(work);
  const key = mysql ? "VARBINARY(128)" : "TEXT";
  const json = mysql ? "JSON" : "JSONB";
  const indexes = {
    history: "parent_id, created_at, task_id", parent: "parent_id, agent_id, created_at",
    pending: "sent, repair_at, created_at", expiry: "busy, deadline",
  };
  const body = `task_id ${key} PRIMARY KEY, parent_id ${key} NOT NULL, child_id ${key} NOT NULL,
    root_id ${key} NOT NULL, user_id ${mysql ? "VARBINARY(1024)" : "TEXT"} NOT NULL,
    agent_id ${key} NOT NULL, agent_type TEXT NOT NULL, run_id TEXT NOT NULL, tool_call_id TEXT NOT NULL,
    depth INT NOT NULL, route ${json} NOT NULL, prompt ${mysql ? "LONGTEXT" : "TEXT"} NOT NULL, background BOOLEAN NOT NULL,
    created_at BIGINT NOT NULL, deadline BIGINT NOT NULL, completed_at BIGINT, status VARCHAR(24) NOT NULL,
    cancelled BOOLEAN NOT NULL DEFAULT FALSE, sent BOOLEAN NOT NULL DEFAULT FALSE, result ${json},
    repair_at BIGINT NOT NULL DEFAULT 0, title TEXT, remaining_ms BIGINT,
    busy INT, root_slot INT, user_slot INT,
    UNIQUE (child_id, busy), UNIQUE (root_id, root_slot), UNIQUE (user_id, user_slot)`;
  if (mysql) return [`CREATE TABLE IF NOT EXISTS ${table} (${body},
    ${Object.entries(indexes).map(([name, fields]) => `INDEX idx_${name} (${fields})`).join(", ")}
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`];
  return [`CREATE TABLE IF NOT EXISTS ${table} (${body})`,
    ...Object.entries(indexes).map(([name, fields]) =>
      `CREATE INDEX IF NOT EXISTS ${table}_${name}_idx ON ${table} (${fields})`)];
}

function decode(row: SqlRow): ManagedTask {
  return {
    taskId: String(row.task_id), parentId: String(row.parent_id), childId: String(row.child_id),
    rootId: String(row.root_id), userId: String(row.user_id), agentId: String(row.agent_id),
    type: String(row.agent_type), runId: String(row.run_id), toolCallId: String(row.tool_call_id),
    route: decodeJson(row.route), prompt: String(row.prompt), background: !!row.background,
    ...(row.title == null ? {} : { title: String(row.title) }),
    ...(row.remaining_ms == null ? {} : { remainingMs: Number(row.remaining_ms) }),
    createdAt: Number(row.created_at), deadline: Number(row.deadline), sent: !!row.sent,
    cancelled: !!row.cancelled, ...(row.result == null ? {} : { result: decodeJson(row.result) }),
  };
}

type Query = (sql: string, params: unknown[]) => Promise<SqlRow[]>;

export class SqlTasks implements ManagedTaskStore {
  private readonly query: Query;
  private readonly table: string;
  private readonly events: string;
  private readonly holder: string;
  private readonly owner: string;
  private readonly now: string;
  constructor(query: Query, work: string, owner: string, now: string, events: string) {
    this.query = query;
    this.table = taskTable(work);
    this.events = events;
    this.owner = owner;
    this.now = now;
    this.holder = `SELECT session_id FROM ${work} WHERE session_id = ? AND lease_owner = ?
      AND fence = ? AND lease_until > ${now}`;
  }
  private async find(filter: string, ...params: unknown[]) {
    const rows = await this.query(`SELECT * FROM ${this.table} WHERE ${filter}`, params);
    // A missing column must not turn into the literal user ID "undefined".
    return rows.filter(row => row.user_id != null).map(decode);
  }
  async page(parent: string, limit: number, before?: { createdAt: number; taskId: string }, background?: "active" | "all") {
    const filter = background ? "AND background" + (background === "active" ? " AND busy = 1" : "") : "";
    const cursor = before ? "AND (created_at < ? OR (created_at = ? AND task_id < ?))" : "";
    const args = before ? [before.createdAt, before.createdAt, before.taskId] : [];
    const rows = await this.query(`SELECT task_id, agent_id, agent_type, created_at, background, status, title, result FROM ${this.table}
      WHERE parent_id = ? ${filter} ${cursor} ORDER BY created_at DESC, task_id DESC LIMIT ?`, [parent, ...args, limit]);
    return rows.map(row => ({ taskId: String(row.task_id), agentId: String(row.agent_id), type: String(row.agent_type),
      title: String(row.title ?? row.agent_id),
      summary: row.result == null ? undefined : decodeJson<SubagentCompletion>(row.result).output.slice(0, 500),
      createdAt: Number(row.created_at), background: !!row.background, status: String(row.status) as ManagedTaskSummary["status"] }));
  }
  async get(id: string) { return (await this.find("task_id = ?", id))[0]; }
  async active(id: string) { return (await this.find("child_id = ? AND busy = 1", id))[0]; }
  async previous(parent: string, name: string) {
    return (await this.find("parent_id = ? AND agent_id = ? ORDER BY created_at DESC LIMIT 1", parent, name))[0];
  }
  async insert(t: ManagedTask, fence: number, limits: ManagedTaskLimits) {
    // Slot uniqueness is the cross-worker arbiter. An optimistic collision retries with fresh slots.
    const slot = async (key: "root" | "user", value: string, limit: number) => {
      const rows = await this.query(`SELECT ${key}_slot AS n FROM ${this.table}
        WHERE ${key}_id = ? AND ${key}_slot IS NOT NULL`, [value]);
      const used = new Set(rows.map(r => Number(r.n)));
      for (let i = 0; i < limit; i++) if (!used.has(i)) return i;
      throw new Error("Subagent quota reached");
    };
    for (let i = 0; ; i++) {
      const root = await slot("root", t.rootId, limits.perRoot ?? 32);
      const userSlot = await slot("user", t.userId, limits.perUser ?? 128);
      try {
        await this.query(`INSERT INTO ${this.table}
          (task_id, parent_id, child_id, root_id, user_id, agent_id, agent_type, run_id, tool_call_id,
           depth, route, prompt, background, created_at, deadline, status, busy, root_slot, user_slot, repair_at, title)
          SELECT ?, session_id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 1, ?, ?, ${this.now}, ?
          FROM (${this.holder} FOR UPDATE) AS holder`,
        [t.taskId, t.childId, t.rootId, t.userId, t.agentId, t.type, t.runId, t.toolCallId, t.route.length,
          JSON.stringify(t.route), t.prompt, t.background, t.createdAt, t.deadline, root, userSlot, t.title ?? null, t.parentId, this.owner, fence]);
        if (!await this.get(t.taskId)) throw new WorkLeaseLostError(t.parentId);
        return;
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        if (await this.get(t.taskId)) return;
        if (await this.active(t.childId)) throw new Error("Agent is busy");
        if (i >= 15) throw new Error("Subagent quota contention");
      }
    }
  }
  async updateClock(t: ManagedTask, fence: number) {
    await this.query(`UPDATE ${this.table} SET status = ?, deadline = ?, remaining_ms = ?
      WHERE task_id = ? AND busy = 1 AND NOT cancelled AND EXISTS (${this.holder} FOR UPDATE)`,
    [t.remainingMs === undefined ? "running" : "waiting_user", t.deadline, t.remainingMs ?? null, t.taskId, t.childId, this.owner, fence]);
  }
  async finish(t: ManagedTask, result: SubagentCompletion, fence: number, ifQuiet = false) {
    const holder = this.holder + (ifQuiet ? " AND NOT woken FOR UPDATE" : " FOR UPDATE");
    await this.query(`UPDATE ${this.table} SET status = ?, result = ?, completed_at = ?,
      sent = FALSE, busy = NULL, user_slot = NULL, root_slot = NULL, repair_at = ${this.now}
      WHERE task_id = ? AND busy = 1 AND EXISTS (${holder})`,
    [result.status, JSON.stringify(result), Date.now(), t.taskId, t.childId, this.owner, fence]);
    if (!(await this.get(t.taskId))?.result && (!ifQuiet || !(await this.query(this.holder, [t.childId, this.owner, fence])).length)) {
      throw new WorkLeaseLostError(t.childId);
    }
  }
  async sent(t: ManagedTask) {
    await this.query(`UPDATE ${this.table} SET sent = TRUE ${t.result ? "" : ", status = CASE WHEN remaining_ms IS NULL THEN 'running' ELSE status END"}
      WHERE task_id = ? AND busy IS ${t.result ? "" : "NOT"} NULL`, [t.taskId]);
  }
  async expired(now: number) {
    return (await this.query(`SELECT child_id FROM ${this.table} WHERE busy = 1 AND deadline <= ? AND repair_at <= ?
      ORDER BY GREATEST(deadline, repair_at), child_id LIMIT 32`, [now, now]))
      .map(row => String(row.child_id));
  }
  async hasPendingResult(parentId: string) {
    return (await this.query(`SELECT 1 FROM ${this.table} t WHERE t.parent_id = ?
      AND t.background AND (t.busy = 1 OR (NOT t.sent AND NOT EXISTS (
        SELECT 1 FROM ${this.events} e WHERE e.session_id = t.parent_id
          AND e.event_id = CONCAT('${doneId("")}', t.task_id) AND e.is_input AND e.processed_at IS NOT NULL
      ))) LIMIT 1`, [parentId])).length > 0;
  }
  outbox() {
    return this.find(`sent = FALSE AND repair_at <= ${this.now} AND (busy IS NULL OR (background AND deadline > ${this.now}))
      ORDER BY repair_at, created_at LIMIT 32`);
  }
  async deferDelivery(task: ManagedTask, until: number) {
    // A late failure of the spawn must never postpone a child's completion.
    await this.query(`UPDATE ${this.table} SET repair_at = GREATEST(repair_at, ${task.result ? "?" : "LEAST(deadline, ?)"})
      WHERE task_id = ? AND sent = FALSE AND busy IS ${task.result ? "" : "NOT"} NULL`, [until, task.taskId]);
  }
  async deferExpiry(childId: string, observedAt: number, until: number) {
    await this.query(`UPDATE ${this.table} SET repair_at = GREATEST(repair_at, ?)
      WHERE child_id = ? AND busy = 1 AND deadline <= ?`, [until, childId, observedAt]);
  }
  prepared(parent: string) {
    return this.find("parent_id = ? AND sent = FALSE AND NOT background AND busy = 1", parent);
  }
  async cancelled(id: string) {
    const rows = await this.query(`SELECT cancelled FROM ${this.table} WHERE task_id = ?`, [id]);
    return !rows.length || !!rows[0]?.cancelled;
  }
  async cancel(parent: string, id: string, fence?: number) {
    const guard = fence === undefined ? "" : ` AND EXISTS (${this.holder} FOR UPDATE)`;
    await this.query(`UPDATE ${this.table} SET cancelled = TRUE, deadline = 0, repair_at = 0
      WHERE parent_id = ? AND task_id = ? AND busy = 1${guard}`,
    [parent, id, ...(fence === undefined ? [] : [parent, this.owner, fence])]);
  }
  async cancelRoot(root: string, fence: number) {
    await this.query(`UPDATE ${this.table} SET cancelled = TRUE, deadline = 0, repair_at = 0
      WHERE root_id = ? AND busy = 1 AND EXISTS (${this.holder} FOR UPDATE)`, [root, root, this.owner, fence]);
  }
  async childIds(parent: string) {
    return (await this.query(`SELECT DISTINCT child_id FROM ${this.table} WHERE parent_id = ?`, [parent])).map(r => String(r.child_id));
  }
  async purge(parent: string) { await this.query(`DELETE FROM ${this.table} WHERE parent_id = ?`, [parent]); }
}

