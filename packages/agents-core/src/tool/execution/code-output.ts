import type { AgentRecord } from "../../store/store.ts";

/** Execution output is independent of the approval replay KV. Never log dispatch inputs or return payloads. */
export type CodeRunEvent =
  | { type: "open" }
  | { type: "console"; stream: "stdout" | "stderr"; text: string }
  | { type: "tool.completed"; name: string; ok: boolean; ms: number }
  | { type: "result" | "error"; text: string };

export const CODE_OUTPUT_RECORD = "code_output";
export const CODE_ADDRESS = /^code-run:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export function renderCodeOutput(event: CodeRunEvent): string {
  switch (event.type) {
    case "open": return "";
    case "console": return event.text;
    case "tool.completed": return "[tools." + event.name + " -> " + (event.ok ? "ok" : "error") + " (" + event.ms + " ms)]\n";
    case "result": return "--- result ---\n" + event.text + "\n";
    case "error": return "--- failed ---\n" + event.text + "\n";
  }
}

export function codeOutputRecord(record: AgentRecord): { text: string; endBytes: number } | undefined {
  if (record.type !== "custom" || record.name !== CODE_OUTPUT_RECORD || !record.data || typeof record.data !== "object") return;
  const data = record.data as Partial<CodeRunEvent> & { endBytes?: number };
  if (typeof data.endBytes !== "number" || !Number.isSafeInteger(data.endBytes) || data.endBytes < 0) return;
  switch (data.type) {
    case "console":
    case "result":
    case "error":
      if (typeof data.text !== "string") return;
      break;
    case "tool.completed":
      if (typeof data.name !== "string" || typeof data.ok !== "boolean" || typeof data.ms !== "number") return;
      break;
    case "open": break;
    default: return;
  }
  return { text: renderCodeOutput(data as CodeRunEvent), endBytes: data.endBytes };
}
