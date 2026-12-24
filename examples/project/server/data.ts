import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { PgExecutor } from "operon-agents/advanced";
import type { SessionService } from "operon-managed-agents/server";
import { ManagedConflictError, ManagedServerError } from "operon-managed-agents/server";

export const schema = `
CREATE TABLE IF NOT EXISTS projects (
  user_id text NOT NULL, id text NOT NULL, name text NOT NULL, goal text NOT NULL, rules text NOT NULL,
  main_id text UNIQUE, status text NOT NULL DEFAULT 'active', consecutive int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id,id)
);
CREATE TABLE IF NOT EXISTS project_threads (
  user_id text NOT NULL, project text NOT NULL, id text NOT NULL, title text NOT NULL,
  start_key text NOT NULL, first_prompt text NOT NULL,
  by_user boolean NOT NULL, session_id text UNIQUE, first_message_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id,project,id), UNIQUE(user_id,project,start_key),
  FOREIGN KEY (user_id,project) REFERENCES projects(user_id,id)
);`;

export type Brief = { name: string; goal: string; rules: string };
export type Project = Brief & {
  id: string; main_id: string; status: "active" | "archiving" | "archived"; consecutive: number;
};
export type Start = { title: string; prompt: string };
export type Thread = {
  id: string; project: string; title: string; created_at: Date;
  session_id: string | null; first_prompt: string; first_message_id: string | null; by_user: boolean;
};

export function found<T>(value: T | undefined): T {
  if (value === undefined) throw new ManagedServerError(404, "not_found_error", "Project or thread not found");
  return value;
}

// Each verified account has one instance in this single-process deployment.
export class Account {
  readonly sessions: SessionService;
  readonly updates = new EventEmitter();

  constructor(readonly userId: string, private readonly pool: PgExecutor, service: SessionService) {
    this.sessions = service.asUser(userId);
    this.updates.setMaxListeners(0);
  }

  async rows<T>(sql: string, ...args: unknown[]): Promise<T[]> {
    return (await this.pool.query(sql, [this.userId, ...args])).rows as T[];
  }

  async create(brief: Brief) {
    const id = randomUUID();
    await this.rows(`INSERT INTO projects(user_id,id,name,goal,rules) VALUES ($1,$2,$3,$4,$5)`,
      id, brief.name, brief.goal, brief.rules);
    return this.bindMain(id, brief.name);
  }

  async bindMain(id: string, name: string) {
    const session = await this.sessions.create({
      agent: "project-main", environment_id: "project", title: name,
    }, { operationId: "project-main:" + id });
    const project = found((await this.rows<Project>(`UPDATE projects SET main_id=COALESCE(main_id,$3)
      WHERE user_id=$1 AND id=$2 RETURNING *`, id, session.id))[0]);
    return project;
  }

  async list() {
    return this.rows<Project>("SELECT id,name,goal,rules,status,main_id,consecutive FROM projects WHERE user_id=$1 AND main_id IS NOT NULL ORDER BY created_at DESC");
  }

  async project(id: string, writable = false) {
    const project = found((await this.rows<Project>("SELECT * FROM projects WHERE user_id=$1 AND id=$2 AND main_id IS NOT NULL", id))[0]);
    if (writable && project.status !== "active") throw new ManagedConflictError("Project is closed");
    return project;
  }

  async identity(session: string) {
    const [thread] = await this.rows<Thread>("SELECT * FROM project_threads WHERE user_id=$1 AND session_id=$2", session);
    if (thread) return { project: await this.project(thread.project), thread };
    const [project] = await this.rows<Project>("SELECT * FROM projects WHERE user_id=$1 AND main_id=$2", session);
    return { project: found(project), thread: undefined };
  }
}
