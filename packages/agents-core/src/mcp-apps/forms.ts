import type { Client, CallToolResult, InputResponses } from "@modelcontextprotocol/client";
import { CallToolResultSchema, ElicitResultSchema } from "@modelcontextprotocol/core";
import { z } from "zod";

/** A person's answer to a form (MCP `elicitation/create`). */
export interface McpElicitResult {
  [key: string]: unknown;
  action: "accept" | "decline" | "cancel";
  content?: Record<string, unknown>;
}

/** Shows `params` (an `elicitation/create` request's params) to the person and returns their answer. */
export type McpElicitHandler = (params: Record<string, unknown>) => Promise<McpElicitResult>;

const ELICIT_METHODS = ["elicitation/create", "openai/elicitation/create"] as const;

/**
 * Answers server-initiated forms on `client` (both the standard and the OpenAI method). Only on a
 * connection that serves one session: the request carries nothing that ties it to a call.
 */
export function handleServerElicitation(client: Client, elicit: McpElicitHandler): void {
  for (const method of ELICIT_METHODS) {
    client.setRequestHandler(method, { params: z.record(z.string(), z.unknown()) }, (params) => elicit(params));
  }
}

const InputRequiredSchema = z.object({
  resultType: z.literal("input_required"),
  requestState: z.unknown().optional(),
  inputRequests: z.record(
    z.string(),
    z.object({
      method: z.enum(ELICIT_METHODS),
      params: z.record(z.string(), z.unknown()),
    }),
  ),
});

export interface CallToolWithInputOptions {
  readonly signal?: AbortSignal;
  readonly timeout?: number;
  readonly meta?: Record<string, unknown>;
  /** Rounds before giving up on a server that keeps asking. Default 8. */
  readonly maxRounds?: number;
}

/**
 * `tools/call` that answers request-scoped input (`resultType: "input_required"`): each round's
 * forms go through `elicit`, and the call is sent again with `inputResponses` + `requestState`
 * until the server returns a tool result. Unlike server-initiated elicitation, this is tied to the
 * call, so it works on a connection shared by many sessions.
 */
export async function callToolWithInput(
  client: Client,
  name: string,
  args: Record<string, unknown> | null,
  elicit: McpElicitHandler,
  options: CallToolWithInputOptions = {},
): Promise<CallToolResult> {
  let response: { inputResponses?: InputResponses; requestState?: unknown } = {};
  const requestOptions = {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
  };
  for (let round = 0; round < (options.maxRounds ?? 8); round++) {
    const result = client.getProtocolEra() === "modern"
      ? await client.callTool({ name, arguments: args ?? undefined, _meta: options.meta, ...response },
          { ...requestOptions, allowInputRequired: true })
      : await client.request(
          {
            method: "tools/call",
            params: {
              name,
              ...(args !== null ? { arguments: args } : {}),
              ...response,
              ...(options.meta !== undefined ? { _meta: options.meta } : {}),
            },
          },
          z.union([InputRequiredSchema, CallToolResultSchema]),
          requestOptions,
        );
    if (!("resultType" in result) || result.resultType !== "input_required") return CallToolResultSchema.parse(result);
    const pending = InputRequiredSchema.parse(result);
    const inputResponses: InputResponses = {};
    for (const [id, input] of Object.entries(pending.inputRequests)) {
      options.signal?.throwIfAborted();
      inputResponses[id] = ElicitResultSchema.parse(await elicit(input.params));
    }
    response = { inputResponses, requestState: pending.requestState };
  }
  throw new Error(`MCP tool "${name}" asked for input too many times.`);
}
