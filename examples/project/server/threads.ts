import { randomUUID } from "node:crypto";
import { ManagedConflictError } from "operon-managed-agents/server";
import type { ManagedInputEvent, MessageMode } from "operon-managed-agents/protocol";
import type { Account, Project, Start, Thread } from "./data.ts";
import { found } from "./data.ts";

const DELEGATION_LIMIT = 20;
const limitMessage = "Consecutive delegation limit reached. Stop dispatching and tell the user to reply to continue.";

export class Threads {
  constructor(readonly account: Account, readonly project: string) {}

  list() {
    return this.account.rows<Thread>("SELECT * FROM project_threads WHERE user_id=$1 AND project=$2 ORDER BY created_at", this.project);
  }

  async get(id: string) {
    return found((await this.account.rows<Thread>("SELECT * FROM project_threads WHERE user_id=$1 AND project=$2 AND id=$3", this.project, id))[0]);
  }

  async start(input: Start, key: string, byUser = false) {
    // Charge only the request that reserves the thread. The thread ID also
    // identifies its first message across retries and service restarts.
    const [reserved] = await this.account.rows<Thread>(`WITH active AS (
      SELECT consecutive FROM projects WHERE user_id=$1 AND id=$2 AND status='active' FOR UPDATE
    ), reserved AS (
      INSERT INTO project_threads(user_id,project,id,start_key,first_prompt,title,by_user)
      SELECT $1,$2,$3,$4,$5,$6,$7 FROM active WHERE $7 OR consecutive < $8
      ON CONFLICT (user_id,project,start_key) DO NOTHING RETURNING *
    ) UPDATE projects SET consecutive=CASE WHEN $7 THEN 0 ELSE consecutive+1 END
      FROM reserved WHERE projects.user_id=$1 AND projects.id=$2 RETURNING reserved.*`,
      this.project, randomUUID(), key, input.prompt, input.title, byUser, DELEGATION_LIMIT);
    const project = await this.account.project(this.project, true);
    const thread = reserved ?? (await this.account.rows<Thread>(`SELECT * FROM project_threads
      WHERE user_id=$1 AND project=$2 AND start_key=$3`, this.project, key))[0];
    if (!thread) throw new ManagedConflictError(limitMessage);
    return this.launch(project, thread);
  }

  private async bind(project: Project, thread: Thread) {
    if (!thread.session_id) {
      const candidate = await this.account.sessions.create({
        agent: "project-thread", environment_id: "project", title: thread.title,
      }, { reportTo: project.main_id, operationId: "project:" + thread.id });
      thread = found((await this.account.rows<Thread>(`UPDATE project_threads SET session_id=COALESCE(session_id,$4)
        WHERE user_id=$1 AND project=$2 AND id=$3 RETURNING *`, this.project, thread.id, candidate.id))[0]);
    }
    return thread;
  }

  async launch(project: Project, thread: Thread) {
    thread = await this.bind(project, thread);
    let messageId = thread.first_message_id;
    if (!messageId) {
      messageId = thread.by_user
        ? await this.prompt(thread.session_id!, thread.first_prompt, thread.id)
        : (await this.account.sessions.delegate(thread.session_id!, {
            operationId: thread.id, text: thread.first_prompt, mode: "follow_up",
          })).messageId;
      await this.account.rows(`UPDATE project_threads SET first_message_id=$4
        WHERE user_id=$1 AND project=$2 AND id=$3`, this.project, thread.id, messageId);
      this.account.updates.emit(this.project);
    }
    return { thread_id: thread.id, messageId };
  }

  private async prompt(session: string, text: string, key: string, mode: MessageMode = "steer") {
    const { data } = await this.account.sessions.sendEvents(session, {
      events: [{ type: "user.message", mode, content: [{ type: "text", text }] }],
    }, key);
    return data[0]!.id;
  }

  async send(id: string, text: string, key: string, mode: MessageMode = "follow_up") {
    const session = this.ready(await this.get(id));
    const [charged] = await this.account.rows(`UPDATE projects SET consecutive=consecutive+1
      WHERE user_id=$1 AND id=$2 AND status='active' AND consecutive < $3 RETURNING id`, this.project, DELEGATION_LIMIT);
    if (!charged) {
      await this.account.project(this.project, true);
      throw new ManagedConflictError(limitMessage);
    }
    const receipt = await this.account.sessions.delegate(session, { operationId: key, text, mode });
    this.account.updates.emit(this.project);
    return receipt;
  }

  private ready(thread: Thread) {
    if (!thread.session_id || !thread.first_message_id) throw new ManagedConflictError("Thread is starting");
    return thread.session_id;
  }

  async chat(threadId: string | null, text: string, key: string, mode?: MessageMode) {
    const project = await this.account.project(this.project, true);
    const session = threadId ? this.ready(await this.get(threadId)) : project.main_id;
    await this.account.rows("UPDATE projects SET consecutive=0 WHERE user_id=$1 AND id=$2", this.project);
    const messageId = await this.prompt(session, text, key, mode);
    this.account.updates.emit(this.project);
    return { messageId };
  }

  async control(threadId: string | null, event: Exclude<ManagedInputEvent, { type: "user.message" }>, key: string) {
    const project = await this.account.project(this.project, true);
    const session = threadId ? this.ready(await this.get(threadId)) : project.main_id;
    const result = await this.account.sessions.sendEvents(session, { events: [event] }, key);
    this.account.updates.emit(this.project);
    return result.data[0];
  }

  async archive() {
    await this.account.rows("UPDATE projects SET status='archiving' WHERE user_id=$1 AND id=$2 AND status='active'", this.project);
    this.account.updates.emit(this.project);
    const project = await this.account.project(this.project);
    if (project.status === "archived") return;
    // Close the destination first so a racing report cannot restart the main agent.
    const threads = await Promise.all((await this.list()).map(t => this.bind(project, t)));
    await this.account.sessions.archive(project.main_id, { discardPending: true });
    await Promise.all(threads.map(t => this.account.sessions.archive(t.session_id!, { discardPending: true })));
    await this.account.rows("UPDATE projects SET status='archived' WHERE user_id=$1 AND id=$2", this.project);
    this.account.updates.emit(this.project);
  }
}
