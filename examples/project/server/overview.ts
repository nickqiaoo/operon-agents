import type { ManagedStreamEvent } from "operon-managed-agents/protocol";
import type { SessionService } from "operon-managed-agents/server";
import type { Account, Project, Thread } from "./data.ts";
import { Threads } from "./threads.ts";

export function changesOverview(event: ManagedStreamEvent) {
  return event.type.startsWith("session.") || event.type === "agent.message" || event.type === "user.message" ||
    event.type === "agent.tool_result" || (event.type === "agent.tool_use" && event.evaluated_permission === "ask");
}

export async function threadInfo(sessions: SessionService, thread: Thread) {
  const session = thread.session_id;
  const report = session ? await sessions.latestReport(session) : undefined;
  return {
    id: thread.id, title: thread.title,
    sessionId: session, firstMessageId: thread.first_message_id,
    status: session ? (await sessions.retrieve(session)).status : "starting",
    report,
  };
}

type Message = {
  id: string; author: string; text: string; queued: boolean; at: string | null;
  action?: "start" | "send"; threadId?: string;
};
type Approval = { id: string; title: string; detail: string };

function startedThread(content: unknown): unknown {
  const block = Array.isArray(content) ? content[0] : undefined;
  if (block?.type !== "text") return;
  try { return JSON.parse(block.text)?.thread_id; }
  catch { return; }
}

async function conversation(sessions: SessionService, session: string | null, includeApprovals: boolean) {
  const messages: Message[] = [];
  const approvals: Approval[] = [];
  let lastError: string | undefined;
  if (!session) return { messages, approvals, lastError, updatedAt: null };
  let batch = await sessions.listEvents(session, { order: "desc", limit: 100 });
  let updatedAt = batch.data.find(e => e.processed_at)?.processed_at;
  // Place a link at the call site only after that call has succeeded.
  const results = new Map<string, unknown>();
  for (const event of batch.data) {
    if (event.type === "agent.tool_result" && !event.is_error) results.set(event.tool_use_id, event.content);
  }
  for (const event of [...batch.data].reverse()) {
    switch (event.type) {
      case "user.message":
      case "agent.message":
        messages.push({
          id: event.id, at: event.processed_at, text: event.content.map(b => b.text).join("\n"),
          author: event.type === "agent.message" ? "Agent" : event.delegation ? "Coordinator" : "You",
          queued: event.type === "user.message" && event.disposition === "pending",
        });
        break;
      case "agent.tool_use": {
        if (!results.has(event.id)) break;
        if (event.name !== "project_thread_start" && event.name !== "project_thread_send") break;
        const action = event.name === "project_thread_start" ? "start" : "send";
        const threadId = action === "start"
          ? startedThread(results.get(event.id))
          : (event.input as { thread_id?: string } | null)?.thread_id;
        if (typeof threadId === "string") messages.push({
          id: event.id, at: event.processed_at, author: "Agent", text: "", queued: false, action, threadId,
        });
        break;
      }
      case "session.status_running":
        lastError = undefined;
        break;
      case "session.error":
        lastError = event.error.message;
        break;
      case "session.status_idle":
        if (event.stop_reason.type === "end_turn" && event.stop_reason.outcome === "failed") {
          lastError = event.stop_reason.error.message;
        }
        break;
    }
  }
  if (!includeApprovals) return { messages, approvals, lastError, updatedAt };

  const answered = new Set<string>();
  const needed = new Set<string>();
  let foundStatus = false;
  for (;;) {
    for (const event of batch.data) {
      updatedAt ??= event.processed_at;
      if (!foundStatus && event.type === "session.status_idle") {
        if (event.stop_reason.type === "requires_action") for (const id of event.stop_reason.event_ids) needed.add(id);
        foundStatus = true;
      }
      if (event.type === "session.status_running" || event.type === "user.interrupt") foundStatus = true;
      if (event.type === "user.tool_confirmation" || event.type === "agent.tool_result") answered.add(event.tool_use_id);
      if (needed.delete(event.id) && !answered.has(event.id) && event.type === "agent.tool_use") {
        const display = event.input as Partial<Approval> | null;
        approvals.push({
          id: event.id, title: display?.title ?? event.name, detail: display?.detail ?? "",
        });
      }
    }
    if (!batch.next_page || (foundStatus && !needed.size)) break;
    batch = await sessions.listEvents(session, { order: "desc", limit: 100, page: batch.next_page });
  }
  return { messages, approvals: approvals.reverse(), lastError, updatedAt };
}

export async function overview(account: Account, project: Project) {
  const sessions = account.sessions;
  const active = project.status === "active";
  const main = {
    ...await conversation(sessions, project.main_id, false),
    status: (await sessions.retrieve(project.main_id)).status,
  };
  const threads = await Promise.all((await new Threads(account, project.id).list()).map(async t => {
    const chat = await conversation(sessions, t.session_id, active);
    return { ...chat, ...await threadInfo(sessions, t), updatedAt: chat.updatedAt ?? t.created_at.toISOString() };
  }));
  return { project, main, threads };
}

export type Overview = Awaited<ReturnType<typeof overview>>;
