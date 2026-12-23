import { setTimeout as sleep } from "node:timers/promises";
import type { McpAnswers, McpClient, McpInputs, McpTaskHandle, McpTaskSnapshot } from "./client.ts";
import type { MCPToolResult } from "./types.ts";

interface TaskTracking {
  answer?(inputs: McpInputs, taskId: string): Promise<McpAnswers>;
  observe?(snapshot: McpTaskSnapshot): Promise<void>;
  park?(reason: string): Promise<void>;
  waitForPoll?(ms: number): Promise<void>;
}

export function pollInterval(value?: number | null): number {
  return Math.max(250, Math.min(30_000, value ?? 2000));
}

/** Only reissue status reads. Losing a reply to tools/call is never grounds to start a second job. */
export async function followTask(
  current: () => McpClient | undefined, handle: McpTaskHandle, signal?: AbortSignal,
  tracking: TaskTracking = {},
): Promise<MCPToolResult> {
  const { answer, observe, park, waitForPoll = ms => sleep(ms, undefined, { signal }) } = tracking;
  const id = handle.taskId;
  let failures = 0;
  const sent = new Set<string>();
  for (;;) {
    signal?.throwIfAborted();
    let snapshot: McpTaskSnapshot;
    try {
      const tasks = current()?.tasks;
      if (!tasks) throw new Error("MCP task connection unavailable");
      snapshot = await tasks.get(id, signal);
      failures = 0;
    } catch (error) {
      signal?.throwIfAborted();
      if (!park || (error as {code?: number})?.code === -32602) throw error;
      await park(error instanceof Error ? error.message : "MCP task connection unavailable");
      await waitForPoll(Math.min(30_000, 500 * 2 ** Math.min(6, failures++)));
      continue;
    }
    if (snapshot.taskId !== id) throw new Error("Server returned a different MCP task ID");
    await observe?.(snapshot);
    switch (snapshot.status) {
      case "completed":
        if (!Array.isArray(snapshot.result?.content)) throw new Error("Missing MCP task output");
        return snapshot.result!;
      case "failed": throw new Error(snapshot.error?.message ?? snapshot.statusMessage ?? "MCP task failed");
      case "cancelled": throw new Error("MCP task cancelled");
      case "input_required": {
        const inputs = Object.fromEntries(Object.entries(snapshot.inputRequests ?? {}).filter(([key]) => !sent.has(key)));
        if (Object.keys(inputs).length) {
          if (!answer) throw new Error("MCP task requires input");
          const responses = await answer(inputs, id);
          const tasks = current()?.tasks;
          if (!tasks) throw new Error("MCP server disconnected before submitting input");
          await tasks.update(id, responses, signal);
          for (const key of Object.keys(responses)) sent.add(key);
          continue;
        }
        break;
      }
    }
    await waitForPoll(pollInterval(snapshot.pollIntervalMs ?? handle.pollIntervalMs));
  }
}
