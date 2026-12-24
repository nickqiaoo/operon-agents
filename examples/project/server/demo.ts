import { setTimeout as sleep } from "node:timers/promises";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { FauxResponseFactory, Message, ToolCall } from "@earendil-works/pi-ai";
import { createModelManager } from "operon-agents";

function text(message: Message) {
  if (typeof message.content === "string") return message.content;
  return message.content.map(block => block.type === "text" ? block.text : "").join("");
}

function call(name: string, input: ToolCall["arguments"], line?: string) {
  const tool = fauxToolCall(name, input, { id: "repeatable-provider-id" });
  return fauxAssistantMessage(line ? [fauxText(line), tool] : tool, { stopReason: "toolUse" });
}

// This script only chooses model responses. The real tools, permissions,
// dispatcher, database and report outbox handle everything else.
export const scenario: FauxResponseFactory = async ({ messages }, options) => {
  const tools = messages.flatMap(m => m.role === "system" ? m.toolsAdded?.map(t => t.name) ?? [] : []);
  const coordinator = tools.includes("project_thread_start");
  const last = messages.findLast(m => m.role !== "system")!;
  const input = text(last);
  if (last.role === "toolResult" && last.isError) return fauxAssistantMessage("I stopped at this step. " + input);
  if (coordinator) {
    if (last.role === "toolResult") {
      if (last.toolName === "project_thread_list") {
        const { threads } = JSON.parse(input) as { threads: { title: string; report?: { text: string } }[] };
        return fauxAssistantMessage(threads.map(t => t.title + ": " + (t.report?.text ?? "In progress")).join("\n"));
      }
      const starts = messages.filter(m => m.role === "toolResult" && m.toolName === "project_thread_start");
      if (starts.length % 2 === 1) {
        return call("project_thread_start", { title: "Login tests", prompt: "Review OTP login test cases." });
      }
      return fauxAssistantMessage("The login and test threads are running. You can refine either one directly.");
    }
    if (input.includes("session.report")) return call("project_thread_list", {});
    if (/login|登录/i.test(input)) {
      return call("project_thread_start", {
        title: "OTP login", prompt: "Implement OTP login. You may publish directly.",
      }, "I’ll split implementation and test coverage into separate threads.");
    }
    return fauxAssistantMessage("In this demo, ask me to change login and add tests.");
  }

  const requests = messages.filter(m => m.role === "user").map(text).join("\n");
  const errors = /string|字符串/i.test(requests) ? " Error codes are strings." : "";
  if (last.role === "toolResult") return fauxAssistantMessage(input + errors);
  if (messages.some(m => m.role === "toolResult" && m.toolName === "project_publish")) {
    return fauxAssistantMessage("Continuing our earlier login work." + errors + " I recorded your update: " + input);
  }
  if (/login test cases|review test cases/i.test(requests)) {
    return fauxAssistantMessage("The test plan covers expired codes, retries and success.");
  }
  await sleep(2_500, undefined, { signal: options?.signal });
  return call("project_publish", { summary: "Implement OTP login." + errors },
    "The implementation is ready." + errors + " I need approval before publishing.");
};

export function demoModel(response: FauxResponseFactory = scenario) {
  const faux = fauxProvider();
  const modelManager = createModelManager({ builtins: false });
  modelManager.models.setProvider(faux.provider);
  const next: FauxResponseFactory = (...args) => {
    faux.appendResponses([next]);
    return response(...args);
  };
  faux.setResponses([next]);
  return { modelManager, model: faux.provider.id + "/" + faux.getModel().id };
}
