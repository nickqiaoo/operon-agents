import { z } from "zod";
import { defineTool } from "../../tool/define.ts";
import { ToolAccesses } from "../../tool/access.ts";
import { globApproval } from "../../tool/support/tool-path.ts";
import type { Tool, ToolResult } from "../../tool/types.ts";
import { isBackgroundTaskTerminal } from "../../tool/background-task.ts";
import type { BackgroundTaskInfo } from "../../tool/background-task.ts";
import type { BackgroundManager } from "./manager.ts";

function text(s: string, isError = false): ToolResult {
  return { content: [{ type: "text", text: s }], isError };
}

function formatPlainObject(record: object): string {
  return Object.entries(record)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => `${key.replaceAll(/[A-Z]/g, (m) => `_${m.toLowerCase()}`)}: ${typeof value === "string" ? value : String(value)}`)
    .join("\n");
}

function formatTaskInfo(info: BackgroundTaskInfo): string {
  return formatPlainObject({
    taskId: info.taskId,
    kind: info.kind,
    status: info.status,
    description: info.description,
    agentId: info.kind === "agent" ? info.agentId : undefined,
    summary: info.kind === "agent" ? info.result?.slice(0, 500) : undefined,
    outputKind: info.outputRef?.kind,
    outputPath: info.outputRef?.kind === "file" ? info.outputRef.path : undefined,
    outputAddress:
      info.outputRef?.kind === "code-run" || info.outputRef?.kind === "conversation" || info.outputRef?.kind === "workflow-run"
        ? info.outputRef.address
        : undefined,
  });
}

export function backgroundListTool(manager: BackgroundManager): Tool {
  return defineTool({
    // The whole background trio is `Background*` (List/Output/Stop) so it never blurs with the
    // structured todo `Task*` tools: this lists RUNNING BACKGROUND tasks; TaskList lists the todos.
    name: "BackgroundList",
    description: [
      "List this conversation's background tasks and their current status, newest first.",
      "- By default only non-terminal (running) tasks; set active_only=false to also include completed/failed/killed/lost ones (lost = left over from a previous process that can no longer be inspected or controlled; treat as terminated).",
      "- After a context compaction, or whenever you are unsure which tasks are running or what their ids are, call this to re-enumerate instead of guessing a task_id.",
      "- limit caps how many tasks are returned (1–100, default 20). This tool is read-only and safe to call anytime, including in plan mode.",
      "- This lists background RUNTIME tasks. For the structured to-do task list, use TaskList instead.",
    ].join("\n"),
    parameters: z.object({
      active_only: z.boolean().default(true).describe("List only non-terminal tasks.").optional(),
      limit: z.number().int().min(1).max(100).default(20).describe("Maximum tasks to return.").optional(),
    }),
    resolve: (args) => ({
      ...globApproval("BackgroundList", (args.active_only ?? true) ? "active" : "all"),
      accesses: ToolAccesses.none(),
      display: { title: "List background tasks" },
      run: async (ctx): Promise<ToolResult> => {
        const activeOnly = args.active_only ?? true;
        const limit = args.limit ?? 20;
        const address = ctx.address ?? "main";
        const local = manager.list(activeOnly).filter(t => (t.parentAddress ?? "main") === address)
          .map(task => ({ at: task.startedAt, text: formatTaskInfo(task) }));
        const remote = address === "main" ? await manager.listRemote?.(activeOnly, limit) ?? [] : [];
        const tasks = [...local, ...remote.map(task => ({ at: task.createdAt, text: formatPlainObject(task) }))]
          .sort((a, b) => b.at - a.at).slice(0, limit);
        const label = activeOnly ? "active_background_tasks" : "background_tasks";
        const header = `${label}: ${String(tasks.length)}`;
        if (tasks.length === 0) return text(`${header}\nNo background tasks found.`);
        return text(`${header}\n${tasks.map(t => t.text).join("\n---\n")}`);
      },
    }),
  });
}

const DEFAULT_STOP_REASON = "Stopped by BackgroundStop";

function terminalStopReason(reason: string | undefined): string {
  const trimmed = reason?.trim();
  return trimmed === undefined || trimmed.length === 0 ? "Task already in terminal state" : trimmed;
}

export function backgroundStopTool(manager: BackgroundManager): Tool {
  return defineTool({
    name: "BackgroundStop",
    description: [
      "Stop a running background task (SIGTERM, then SIGKILL after a grace period). This is a general-purpose stop for any background task, not a bash-specific kill.",
      "- Only use this when a task must genuinely be cancelled — for one finishing normally, wait for its completion notification.",
      "- Stopping is destructive: it may leave partial side effects behind.",
      "- If the task has already finished, this simply returns its current status.",
    ].join("\n"),
    parameters: z.object({
      task_id: z.string().describe("The background task ID to stop."),
      reason: z.string().default(DEFAULT_STOP_REASON).describe("Short reason recorded when the task is stopped.").optional(),
    }),
    resolve: (args) => ({
      ...globApproval("BackgroundStop", args.task_id),
      accesses: ToolAccesses.none(),
      display: { title: `Stop task ${args.task_id}` },
      run: async (): Promise<ToolResult> => {
        const info = manager.getTask(args.task_id);
        if (!info && await manager.cancelRemote?.(args.task_id)) return text("Cancellation requested for " + args.task_id);
        if (!info) return text(`Task not found: ${args.task_id}`, true);

        const trimmed = args.reason?.trim();
        const reason = trimmed === undefined || trimmed.length === 0 ? DEFAULT_STOP_REASON : trimmed;

        if (isBackgroundTaskTerminal(info.status)) {
          return text(`task_id: ${info.taskId}\nstatus: ${info.status}\nreason: ${terminalStopReason(info.stopReason)}`);
        }

        await manager.suppressTerminalNotification(args.task_id);
        const result = await manager.stop(args.task_id, reason);
        if (!result) return text(`Failed to stop task: ${args.task_id}`, true);
        return text(`task_id: ${result.taskId}\nstatus: ${result.status}\nreason: ${result.stopReason ?? reason}`);
      },
    }),
  });
}

/** Session records only. File-backed commands retain Read's path and environment checks. */
export function backgroundOutputTool(manager: BackgroundManager): Tool {
  return defineTool({
    name: "BackgroundOutput",
    description: [
      "Read a page of output from a background RunCode program, workflow or subagent started by this conversation.",
      "Omit cursor to start at the beginning. Pass next_cursor back unchanged to continue. Wait for completion notices instead of polling.",
      "For commands, use Read on the output_log returned by Bash.",
    ].join("\n"),
    parameters: z.object({
      task_id: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/),
      cursor: z.string().min(1).max(64).optional(),
      max_bytes: z.number().int().min(4).max(32 * 1024).optional(),
    }),
    resolve: (args) => ({
      ...globApproval("BackgroundOutput", args.task_id),
      accesses: ToolAccesses.none(),
      display: { title: `Read output of ${args.task_id}` },
      run: async (ctx): Promise<ToolResult> => {
        const info = manager.getTask(args.task_id);
        if (!info || (info.parentAddress ?? "main") !== (ctx.address ?? "main")) {
          return text("Task not found in this conversation.", true);
        }
        const kind = info.outputRef?.kind;
        if (kind === "file") return text("Use Read on the command's output_log.", true);
        if (kind !== "code-run" && kind !== "workflow-run" && kind !== "conversation") {
          return text("This task has no session output.", true);
        }
        const limit = args.max_bytes ?? 16 * 1024;
        const page = await manager.readOutputDelta(info.taskId, args.cursor, limit);
        const fields = {
          task_id: info.taskId, status: info.status, next_cursor: page.nextCursor,
          has_more: page.hasMore === true, replace: page.replace === true,
          output_incomplete: info.outputIncomplete === true,
        };
        return { ...text(formatPlainObject(fields) + "\n\n" + page.content), details: fields };
      },
    }),
  });
}
