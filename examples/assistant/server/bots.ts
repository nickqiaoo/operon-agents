import { EventEmitter } from "node:events";
import type { PgPool, QuestionItem, ToolDisplay } from "operon-agents/advanced";
import type { SessionService } from "operon-managed-agents/server";
import { z } from "zod";

export const schema = `
CREATE TABLE IF NOT EXISTS assistants (
  owner_key text NOT NULL, id text NOT NULL, name text NOT NULL, role text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner_key, id)
);
CREATE TABLE IF NOT EXISTS assistant_messages (
  owner_key text NOT NULL, bot text NOT NULL, id text NOT NULL, body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner_key, bot, id), FOREIGN KEY(owner_key, bot) REFERENCES assistants
);
`;

export const profile = z.strictObject({
  name: z.string().trim().min(1).max(60),
  role: z.string().max(2000).default("Help with travel and correspondence."),
});

type Profile = z.infer<typeof profile>;
export type Bot = Profile & { id: string };

async function history(sessions: SessionService, id: string, agents: string[]) {
  let batch = await sessions.listEvents(id, { order: "desc", limit: 100 });
  const events = [...batch.data].reverse();
  const approvals = [];
  // Only look further back for the latest unanswered requests of each waiting agent and the main session.
  const waiting = new Set(["main", ...agents]);
  const answered = new Set<string>();
  const needed = new Map<string, string | undefined>();
  for (;;) {
    for (const event of batch.data) {
      if (event.type === "session.status_running" || event.type === "user.interrupt") waiting.delete("main");
      if (event.type === "session.status_idle") {
        const reason = event.stop_reason;
        if (reason.type === "end_turn") waiting.delete("main");
        else {
          const task = /^sevt_child_(task_[a-f0-9]+)_/.exec(reason.event_ids[0] ?? "")?.[1];
          if (waiting.delete(task ?? "main")) for (const key of reason.event_ids) needed.set(key, task);
        }
      }
      if (event.type === "user.tool_confirmation" || event.type === "agent.tool_result") answered.add(event.tool_use_id);
      if (event.type === "user.custom_tool_result") answered.add(event.custom_tool_use_id);
      const taskId = needed.get(event.id);
      if (needed.delete(event.id) && !answered.has(event.id) && (event.type === "agent.tool_use" || event.type === "agent.custom_tool_use")) {
        const display = event.type === "agent.tool_use" ? event.input as ToolDisplay | null : undefined;
        const request = event.type === "agent.custom_tool_use"
          ? event.input as { display?: { questions: readonly QuestionItem[] } } : undefined;
        approvals.push({
          id: event.id, name: event.name, taskId, title: display?.title ?? event.name,
          detail: display?.detail ?? "", questions: request?.display?.questions,
        });
      }
    }
    if (!batch.next_page || (!waiting.size && !needed.size)) return { events, approvals: approvals.reverse() };
    batch = await sessions.listEvents(id, { order: "desc", limit: 100, page: batch.next_page });
  }
}

export class Bots {
  readonly changes = new EventEmitter();
  constructor(readonly db: PgPool, readonly service: SessionService) { }

  async create(owner: string, input: Profile) {
    const { id } = await this.service.for(owner).create({ agent: "assistant", environment_id: "assistant", title: input.name });
    await this.db.query("INSERT INTO assistants(owner_key,id,name,role) VALUES ($1,$2,$3,$4)",
      [owner, id, input.name, input.role]);
    return id;
  }

  async find(owner: string, id: string) {
    const { rows } = await this.db.query("SELECT id,name,role FROM assistants WHERE owner_key=$1 AND id=$2", [owner, id]);
    return rows[0] as Bot | undefined;
  }

  async say(owner: string, id: string, invocation: string, text: string) {
    await this.db.query(`INSERT INTO assistant_messages(owner_key,bot,id,body)
      VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [owner, id, invocation, text]);
    this.changes.emit(id);
  }

  async snapshot(owner: string, bot: Bot) {
    const id = bot.id;
    const sessions = this.service.for(owner);
    const [session, speech] = await Promise.all([
      sessions.retrieve(id),
      this.db.query(`SELECT id, body, created_at FROM assistant_messages
        WHERE owner_key=$1 AND bot=$2 ORDER BY created_at DESC,id DESC LIMIT 100`, [owner, id]),
    ]);
    const tasks = [];
    let page: string | undefined;
    do {
      const batch = await sessions.listTasks(id, { page, limit: 100 });
      tasks.push(...batch.data);
      page = batch.next_page ?? undefined;
    } while (page);
    const { events, approvals } = await history(sessions, id, tasks.filter(t => t.status === "waiting_user").map(t => t.taskId));
    const chat = [
      ...events.flatMap(e => e.type === "user.message" && !e.delegation ? [{
        id: e.id, by: "You", text: e.content.map(b => b.text).join("\n"),
        at: e.processed_at, disposition: e.disposition
      }] : []),
      ...speech.rows.map(m => ({ id: String(m.id), by: bot.name, text: String(m.body), at: new Date(m.created_at as Date).toISOString() })),
    ].sort((a, b) => (a.at ?? "z").localeCompare(b.at ?? "z")).slice(-100);
    const errors = events.flatMap(e => e.type === "session.error" ? [e.error.message] : []);
    const lastInput = events.findLast(event =>
      (event.type === "user.message" || event.type === "user.interrupt") && event.disposition === "consumed");
    return {
      bot, chat, approvals, errors, tasks: tasks.filter(t => t.background),
      status: session.status, stopped: lastInput?.type === "user.interrupt",
    };
  }
}
