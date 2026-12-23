import { createHash } from "node:crypto";
import type { HarnessSession } from "operon-agents";
import type { ManagedEventResource } from "../protocol/types.ts";
import { remoteRequestId } from "./internal-events.ts";

export interface RemoteRequest {
  readonly task: string;
  readonly event: ManagedEventResource;
}

/** Remote MCP tasks waiting for the user, as the events that ask. The id is derived from the
 *  request, so every holder names the same one alike. */
export function remoteRequests(session: HarnessSession<any>): readonly RemoteRequest[] {
  const tasks = session.mcp?.tasks;
  if (!tasks) return [];
  return (session.background?.list(true) ?? []).flatMap(job => {
    if (job.kind !== "mcp" || !job.remoteTaskId) return [];
    const pending = tasks.pendingInput(job.taskId);
    if (!pending) return [];
    const input = { server: job.serverName, tool: job.toolName, taskId: job.remoteTaskId, pending };
    const key = JSON.stringify([job.taskId, job.serverFingerprint, job.remoteTaskId, Object.keys(pending).sort()]);
    const id = remoteRequestId(createHash("sha256").update(key).digest("hex"));
    return [{ task: job.taskId, event: { type: "agent.custom_tool_use", name: job.toolName, id, processed_at: null, input } }];
  });
}

/** A remote task wants an answer that no connection can take yet. */
export function awaitsConnection(session: HarnessSession<any>): boolean {
  return session.background?.list(true).some(job => job.kind === "mcp" &&
    (job.parked || job.remoteStatus === "input_required" && !session.mcp?.tasks.pendingInput(job.taskId))) === true;
}
