import type { PgExecutor, PgPool } from "operon-agents/advanced";
import type { PeerMember, PeerTeam } from "../types.ts";
import type { TeamRecord } from "../store.ts";
import { freshTeam, TeamStore } from "../store.ts";

export function peersDDL(): string {
  return `
CREATE TABLE IF NOT EXISTS peer_teams (
  user_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  name TEXT NOT NULL,
  leader_id TEXT,
  leader JSONB,
  usage JSONB NOT NULL,
  turns JSONB NOT NULL,
  consecutive INT NOT NULL,
  disbanded_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS peer_team_active ON peer_teams(user_id, team_id) WHERE disbanded_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS peer_team_name ON peer_teams(user_id, COALESCE(leader_id, ''), name) WHERE disbanded_at IS NULL;
CREATE TABLE IF NOT EXISTS peer_members (
  user_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  description TEXT,
  operation_id TEXT NOT NULL,
  session_id TEXT,
  prompt TEXT,
  message_id TEXT,
  removed_at TIMESTAMPTZ,
  PRIMARY KEY(user_id, member_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS peer_member_name ON peer_members(user_id, team_id, name) WHERE removed_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS peer_member_session ON peer_members(user_id, session_id) WHERE removed_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS peer_member_operation ON peer_members(user_id, team_id, operation_id) WHERE removed_at IS NULL;
`;
}

function member(row: Record<string, unknown>): PeerMember {
  return {
    id: String(row.member_id), name: String(row.name), teamId: String(row.team_id),
    type: String(row.type), operationId: String(row.operation_id),
    ...(row.description != null && { description: String(row.description) }),
    ...(row.session_id != null && { sessionId: String(row.session_id) }),
    ...(row.prompt != null && { prompt: String(row.prompt) }),
    ...(row.message_id != null && { messageId: String(row.message_id) }),
  };
}

class PgStore extends TeamStore {
  private readonly pool: PgPool;
  private readonly scope?: string;

  constructor(pool: PgPool, userId?: string) {
    super();
    this.pool = pool;
    this.scope = userId;
  }

  asUser(userId: string): PgStore {
    if (!userId || (this.scope && userId !== this.scope)) throw new Error("Invalid peer userId");
    return new PgStore(this.pool, userId);
  }

  private get userId(): string {
    if (!this.scope) throw new Error("Peers requires a user scope");
    return this.scope;
  }

  protected async read(teamId?: string, db: PgExecutor = this.pool): Promise<TeamRecord[]> {
    const { rows } = await db.query(`
      SELECT t.*, m.members FROM peer_teams t LEFT JOIN LATERAL (
        SELECT jsonb_agg(m.*) members FROM peer_members m
        WHERE m.user_id=t.user_id AND m.team_id=t.team_id AND m.removed_at IS NULL
      ) m ON true
      WHERE t.user_id=$1 AND t.disbanded_at IS NULL${teamId ? " AND t.team_id=$2" : ""}`,
      teamId ? [this.userId, teamId] : [this.userId]);
    return rows.map(row => ({
      id: String(row.team_id), name: String(row.name), leader: (row.leader ?? undefined) as PeerTeam["leader"],
      usage: row.usage as TeamRecord["usage"], turns: row.turns as TeamRecord["turns"],
      consecutive: Number(row.consecutive),
      members: ((row.members ?? []) as Record<string, unknown>[]).map(member),
    }));
  }

  override async memberBySession(sessionId: string): Promise<PeerMember | undefined> {
    const { rows } = await this.pool.query(
      "SELECT * FROM peer_members WHERE user_id=$1 AND session_id=$2 AND removed_at IS NULL", [this.userId, sessionId]);
    return rows[0] && member(rows[0]);
  }

  private async transaction<T>(teamId: string, action: (db: PgExecutor) => Promise<T>): Promise<T> {
    const db = await this.pool.connect?.();
    if (!db) throw new Error("pgStore requires pool.connect() for transactions");
    try {
      await db.query("BEGIN");
      // Lock the logical identity too, so first creation and recreation serialize
      // with a disband even when there is no active row yet.
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify([this.userId, teamId])]);
      const result = await action(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally { db.release(); }
  }

  // A user can lead several teams or join one, even when two workers
  // simultaneously claim different roles for the same session.
  private async checkRole(db: PgExecutor, sessionId: string, leader: boolean) {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
      [JSON.stringify([this.userId, "session", sessionId])]);
    const { rows } = await db.query(leader
      ? "SELECT 1 FROM peer_members WHERE user_id=$1 AND session_id=$2 AND removed_at IS NULL"
      : "SELECT 1 FROM peer_teams WHERE user_id=$1 AND leader_id=$2 AND disbanded_at IS NULL",
    [this.userId, sessionId]);
    if (rows.length) throw new Error("This session already has another team role");
  }

  protected change<T>(teamId: string, apply: (team: TeamRecord) => T, create?: PeerTeam): Promise<T> {
    return this.transaction(teamId, async db => {
      const [current] = await this.read(teamId, db);
      const team = current ?? (create && freshTeam(create));
      if (!team) throw new Error("Unknown or disbanded team");
      const previous = new Map(team.members.map(m => [m.id, JSON.stringify(m)]));
      const value = apply(team);
      const params = [this.userId, teamId, JSON.stringify(team.usage), JSON.stringify(team.turns), team.consecutive];
      if (!current) {
        if (team.leader) await this.checkRole(db, team.leader.sessionId, true);
        await db.query(`INSERT INTO peer_teams(user_id, team_id, usage, turns, consecutive, name, leader_id, leader)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [...params, team.name, team.leader?.agentId ?? null, JSON.stringify(team.leader ?? null)]);
      } else {
        await db.query(`UPDATE peer_teams SET usage=$3, turns=$4, consecutive=$5 WHERE user_id=$1 AND team_id=$2 AND disbanded_at IS NULL`, params);
      }
      for (const m of team.members) {
        if (previous.get(m.id) !== JSON.stringify(m)) {
          if (m.sessionId) await this.checkRole(db, m.sessionId, false);
          await db.query(`INSERT INTO peer_members(user_id, team_id, member_id, name, type, description, operation_id, session_id, prompt, message_id)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
            ON CONFLICT (user_id, member_id) DO UPDATE SET session_id=EXCLUDED.session_id, message_id=EXCLUDED.message_id`,
            [this.userId, teamId, m.id, m.name, m.type, m.description ?? null, m.operationId, m.sessionId ?? null, m.prompt ?? null, m.messageId ?? null]);
        }
        previous.delete(m.id);
      }
      for (const id of previous.keys()) {
        await db.query("UPDATE peer_members SET removed_at=now() WHERE user_id=$1 AND member_id=$2", [this.userId, id]);
      }
      return value;
    });
  }

  disband(teamId: string): Promise<PeerMember[]> {
    return this.transaction(teamId, async db => {
      await db.query("UPDATE peer_teams SET disbanded_at=now() WHERE user_id=$1 AND team_id=$2 AND disbanded_at IS NULL", [this.userId, teamId]);
      const { rows } = await db.query("UPDATE peer_members SET removed_at=now() WHERE user_id=$1 AND team_id=$2 AND removed_at IS NULL RETURNING *", [this.userId, teamId]);
      return rows.map(member);
    });
  }
}

export function pgStore(pool: PgPool) {
  return new PgStore(pool);
}
