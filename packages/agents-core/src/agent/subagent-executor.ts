import type { Usage } from "../protocol/index.ts";
import type { ExecutionUsage } from "../conversation/turn.ts";

/** Resolve these edges against the freshly bound graph on the executing host. */
export interface SubagentRoute {
  readonly parent: string;
  readonly type: string;
}

export interface SubagentRequest {
  readonly runId: string;
  readonly toolCallId: string;
  readonly parent: string;
  readonly type?: string;
  readonly prompt: string;
  readonly name?: string;
  readonly resume?: string;
  readonly description?: string;
  readonly background: boolean;
}

export interface SubagentTicket {
  readonly taskId: string;
  readonly agentId: string;
  readonly type: string;
}

export interface SubagentCompletion extends SubagentTicket {
  readonly status: "completed" | "error" | "aborted";
  readonly output: string;
  readonly usage: Usage;
  readonly executionUsage?: ExecutionUsage;
}

/** Bound to one caller. Only data crosses this boundary, never a child frame or closure. */
export interface SubagentExecutor {
  readonly route?: readonly SubagentRoute[];
  cancel?(taskId: string): Promise<boolean>;
  submit(request: SubagentRequest): Promise<SubagentTicket>;
}

export const SUBAGENT_WAIT = "subagent.task";

