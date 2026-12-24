import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { FauxResponseFactory, Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { createModelManager } from "operon-agents";

type Mail = { id: string; from: string; subject: string; body: string };

function text(message: Message) {
  if (typeof message.content === "string") return message.content;
  return message.content.map(block => block.type === "text" ? block.text : "").join("");
}

function describe(result: ToolResultMessage) {
  const account = result.toolName.split("__")[1]!.slice("mail_".length) + "@example.test";
  const value = text(result);
  if (result.isError) {
    if (value.includes("Reconnect ")) return value;
    if (/HTTP 403|not connected/i.test(value)) return "Reconnect " + account + " in Accounts and try again.";
    if (result.toolName.endsWith("__send_mail") && /denied|declined|rejected/i.test(value)) return "Message not sent. You declined the request.";
    return "Could not reach " + account + ". Check this mailbox in Accounts and try again.";
  }
  if (result.toolName.endsWith("__send_mail")) return "Sent from " + account + ". You can check it in View sent mail.";
  if (result.toolName.endsWith("__read_mail")) {
    const mail: Mail = JSON.parse(value);
    return account + "\n" + mail.subject + " · " + mail.from + "\n" + mail.body;
  }
  const matches: Mail[] = JSON.parse(value);
  return account + "\n" + (matches.map(m => m.subject + " · " + m.from).join("\n") || "No matching messages.");
}

function searchTerm(input: string) {
  const topic = input.match(/关于\s*(.+?)(?:\s*的?邮件|[。？]|$)/)?.[1]
    ?? input.match(/(?:for|about)\s+(.+?)[.?!]?$/i)?.[1];
  return topic?.trim() ?? "Atlas";
}

const demo: FauxResponseFactory = ({ messages }) => {
  const index = messages.findLastIndex(m => m.role === "user" && !text(m).startsWith("<system-reminder>"));
  const input = text(messages[index]!);
  const results = messages.slice(index + 1).filter(m => m.role === "toolResult");
  if (results.length) return fauxAssistantMessage(results.map(describe).join("\n\n"));

  const tools = messages.flatMap(m => m.role === "system" ? m.toolsAdded?.map(t => t.name) ?? [] : []);
  const command = input.split(/关于|\b(?:for|about)\b/i, 1)[0]!;
  const personal = /personal|个人/i.test(command);
  const work = /work|工作/i.test(command);
  const prefixes = ["work", "personal"].filter(name => tools.includes("mcp__mail_" + name + "__search_mail")
    && (personal === work || name === (personal ? "personal" : "work")));
  if (!prefixes.length) return fauxAssistantMessage("Check your mailbox connection in Accounts. New accounts need a new chat.");

  if (/reply|回复|read|读|打开/i.test(command)) {
    const prefix = "mcp__mail_" + prefixes[0] + "__";
    const previous = messages.findLast(m => m.role === "toolResult" && !m.isError && m.toolName === prefix + "search_mail");
    const mail: Mail | undefined = previous && JSON.parse(text(previous))[0];
    if (!mail) return fauxAssistantMessage("Search for Atlas first, then pick a mailbox to read or reply from.");
    const call = /reply|回复/i.test(command)
      ? fauxToolCall(prefix + "send_mail", {
          to: mail.from, subject: "Re: " + mail.subject, body: prefixes[0] === "work"
            ? "Thanks, Mira. I’ll confirm the release checklist by Thursday."
            : "Thanks, Leo. I’ll bring the trail map on Saturday.",
        })
      : fauxToolCall(prefix + "read_mail", { id: mail.id });
    return fauxAssistantMessage(call, { stopReason: "toolUse" });
  }
  const query = searchTerm(input);
  return fauxAssistantMessage(prefixes.map(name => fauxToolCall("mcp__mail_" + name + "__search_mail", { query })),
    { stopReason: "toolUse" });
};

export function demoModel() {
  const faux = fauxProvider();
  const modelManager = createModelManager({ builtins: false });
  modelManager.models.setProvider(faux.provider);
  const next: FauxResponseFactory = (...args) => {
    faux.appendResponses([next]);
    return demo(...args);
  };
  faux.setResponses([next]);
  return { modelManager, model: faux.provider.id + "/" + faux.getModel().id };
}
