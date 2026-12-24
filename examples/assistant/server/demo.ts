import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { FauxResponseFactory, Message, ToolCall } from "@earendil-works/pi-ai";
import { createModelManager } from "operon-agents";

const call = (name: string, args: ToolCall["arguments"]) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const say = (text: string) => call("send_to_user", { text });

function text(message: Message) {
  if (typeof message.content === "string") return message.content;
  return message.content.map(block => block.type === "text" ? block.text : "").join("");
}

export const demo: FauxResponseFactory = ({ messages }) => {
  const tools = messages.flatMap(m => m.role === "system" ? m.toolsAdded?.map(t => t.name) ?? [] : []);
  const last = messages.findLast(m => m.role !== "system" && !text(m).startsWith("<system-reminder>"))!;
  const input = text(last);
  const requests = messages.filter(m => m.role === "user").map(text).join("\n");
  if (tools.includes("send_mail")) {
    if (last.role === "user") {
      return call("send_mail", { to: "manager@example.test", body: "May I take Friday off? I will finish the handover on Thursday." });
    }
    return fauxAssistantMessage(last.role === "toolResult" && !last.isError ? input : "Email draft kept. Sending was declined.");
  }
  if (tools.includes("flight_lookup")) {
    if (!messages.some(m => m.role === "toolResult" && m.toolName === "flight_lookup")) return call("flight_lookup", {});
    return fauxAssistantMessage(/morning/i.test(requests) ? "Sample morning flight to Shanghai leaves at 08:15." : "Sample departures for Shanghai are 08:15 and 16:30.");
  }
  if (last.role === "toolResult") {
    switch (last.toolName) {
      case "send_to_user": return fauxAssistantMessage("Private coordination complete.");
      case "Agent": return say("I’m checking flights and drafting your leave request.");
      case "AgentSend": return say(last.isError ? "That lookup has ended." : "I’ll narrow the search to morning flights.");
      case "BackgroundList": return say(input.slice(0, 2500));
      default: return fauxAssistantMessage("Done.");
    }
  }
  if (input.includes("source=\"subagent\"") || input.includes('"source":"subagent"')) {
    const updates = messages.slice(messages.findLastIndex(m => m.role === "assistant") + 1).filter(m => m.role === "user").map(text).join("\n");
    const results = [...updates.replaceAll('\\"', '"').matchAll(/"output":"([^"]+)"/g)].map(m => m[1]);
    return say(results.join("\n") || "The background agent has finished. Open the assistant panel for details.");
  }
  if (/morning|上午/i.test(input)) return call("AgentSend", { to: "flights", message: "Morning flights only." });
  if (/flights?|上海|航班/i.test(input)) {
    const resume = messages.some(m => m.role === "toolResult" && m.toolName === "Agent");
    return fauxAssistantMessage([
      fauxToolCall("Agent", {
        description: "Friday flights", prompt: "Find Friday flights to Shanghai", run_in_background: true,
        ...(resume ? { resume: "flights" } : { name: "flights", subagent_type: "researcher" })
      }),
      fauxToolCall("Agent", {
        description: "Leave request", prompt: "Draft leave request for Friday and ask to send it.", run_in_background: true,
        ...(resume ? { resume: "mail" } : { name: "mail", subagent_type: "writer" })
      }),
    ], { stopReason: "toolUse" });
  }
  if (/tasks|progress/i.test(input)) return call("BackgroundList", { active_only: false });
  return say("I’m here. Try asking for Friday flights to Shanghai and a leave email.");
};

export function demoModel(scenario: FauxResponseFactory = demo) {
  const faux = fauxProvider();
  const modelManager = createModelManager({ builtins: false });
  modelManager.models.setProvider(faux.provider);
  const next: FauxResponseFactory = (...args) => {
    faux.appendResponses([next]);
    return scenario(...args);
  };
  faux.setResponses([next]);
  return { modelManager, model: faux.provider.id + "/" + faux.getModel().id };
}
