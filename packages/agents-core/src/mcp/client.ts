import type { MCPTool, MCPToolResult, MCPResource, MCPReadResourceResult, MCPCallToolOptions } from "./types.ts";

export type McpArguments = Record<string, unknown>;
export interface McpInput { method: string; params?: McpArguments }
export type McpInputs = Record<string, McpInput>;
export type McpAnswers = Record<string, McpArguments>;
export interface McpTaskHandle {
  taskId: string;
  status: "working" | "input_required" | "completed" | "failed" | "cancelled";
  pollIntervalMs?: number | null;
  ttlMs?: number | null;
  statusMessage?: string;
}
export interface McpTaskSnapshot extends McpTaskHandle {
  inputRequests?: McpInputs;
  result?: MCPToolResult;
  error?: { message: string; code?: number };
}
export type McpCallResult =
  | { type: "complete"; result: MCPToolResult }
  | { type: "input_required"; inputRequests: McpInputs; requestState?: unknown }
  | { type: "task"; task: McpTaskHandle };
export interface McpTasks {
  get(id: string, signal?: AbortSignal): Promise<McpTaskSnapshot>;
  update(id: string, answers: McpAnswers, signal?: AbortSignal): Promise<void>;
  cancel(id: string): Promise<void>;
}
export type McpDelivery = "poll" | "push" | "webhook";
export interface McpEventDefinition {
  name: string;
  description?: string;
  inputSchema: McpArguments;
  payloadSchema: McpArguments;
  delivery: readonly McpDelivery[];
}
export interface McpEventOccurrence {
  eventId: string;
  name: string;
  timestamp: string;
  data: unknown;
  cursor?: string | null;
}
export interface McpSubscriptionOptions {
  name: string;
  arguments?: McpArguments;
  cursor?: string | null;
  delivery?: McpDelivery;
  maxAgeMs?: number;
  onGap?: (cursor: string | null) => void;
}
export interface McpSubscription extends AsyncIterable<McpEventOccurrence> {
  readonly cursor: string | null;
  readonly deliveryMode: McpDelivery;
  cancel(): Promise<void>;
}
export interface McpEvents {
  list(): Promise<readonly McpEventDefinition[]>;
  subscribe(request: McpSubscriptionOptions): Promise<McpSubscription>;
  webhookHandler?(): (request: Request) => Promise<Response>;
}
export interface McpTools {
  list(): Promise<readonly MCPTool[]>;
  call(name: string, args: McpArguments | null, options?: MCPCallToolOptions): Promise<McpCallResult>;
}
export interface McpResources {
  list(): Promise<readonly MCPResource[]>;
  templates(): Promise<readonly { name: string; uriTemplate: string }[]>;
  read(uri: string): Promise<MCPReadResourceResult>;
  subscribe(uri: string, changed: () => void): Promise<() => Promise<void>>;
}
export interface McpPrompts {
  list(): Promise<readonly { name: string; description?: string; arguments?: readonly unknown[] }[]>;
  get(name: string, args?: Record<string, string>): Promise<{ description?: string; messages: readonly unknown[] }>;
}
/** A connected, borrowed view. Only its owning controller can close it. */
export interface McpClient {
  readonly name: string;
  readonly protocolVersion: string;
  readonly capabilities: Readonly<Record<string, unknown>>;
  readonly tools: McpTools;
  readonly resources?: McpResources;
  readonly prompts?: McpPrompts;
  readonly tasks?: McpTasks;
  readonly events?: McpEvents;
}
export interface McpToolPage {
  tools: readonly MCPTool[];
  ttlMs?: number;
  cacheScope?: "public" | "private";
}

