import type { ToolRunContext } from "../tool/types.ts";
import type { McpAnswers, McpInputs } from "./client.ts";

export function inputAnswers(inputs: McpInputs, raw: unknown): McpAnswers {
  const value = typeof raw === "string" ? JSON.parse(raw) : raw;
  const entries = Object.keys(inputs);
  if (!value || typeof value !== "object") throw new Error("Expected MCP form responses");
  return Object.fromEntries(entries.map(key => {
    const item = entries.length === 1 && "action" in value ? value : value[key];
    if (!item || !["accept","decline","cancel"].includes(item.action)) throw new Error("Invalid MCP form response");
    return [key, item];
  }));
}

export async function requestInput(inputs: McpInputs, ctx?: ToolRunContext, signal?: AbortSignal): Promise<McpAnswers | undefined> {
  const entries = Object.entries(inputs);
  if (!entries.length || entries.length > 16 || entries.some(([, v]) => v.method !== "elicitation/create" || v.params?.mode === "url")) {
    throw new Error("Unsupported MCP input request");
  }
  const responder = ctx?.responder;
  if (!ctx || !responder?.requestQuestion || responder.isLiveQuestioner?.() === false) return;
  const responses: McpAnswers = {};
  for (const [key, request] of entries) {
    const question = String(request.params?.message ?? "Provide MCP input") + "\nReturn a JSON object matching " + JSON.stringify(request.params?.requestedSchema);
    const result = await responder.requestQuestion({ turnId: ctx.turnId, toolCallId: ctx.toolCallId,
      questions: [{ question, header: "MCP", multiSelect: false, options: [] }] }, { signal });
    const answers = result && typeof result.answers === "object" ? result.answers : result;
    const text = answers && (answers as Record<string, unknown>)[question];
    responses[key] = typeof text === "string" ? { action: "accept", content: JSON.parse(text) } : { action: "cancel" };
  }
  return responses;
}
