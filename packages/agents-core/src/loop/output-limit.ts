import type { AssistantMessage, Message, TextContent, ToolCall } from "../protocol/index.ts";
import type { PromptOrigin } from "../store/origin.ts";

/**
 * What happens when a response stops at the model's output limit. That is not an answer: the text
 * ends mid-sentence and any tool call in it may be missing half its arguments. The turn goes on
 * instead, so the model can finish, and gives up when several responses in a row do not fit.
 */
export const MAX_OUTPUT_CONTINUATIONS = 3;

const CONTINUE_PROMPT = "<system-reminder>\nYour last response stopped at the output limit. Continue exactly where it broke off, without repeating or summarizing what you already wrote. If a lot is left, work in smaller pieces.\n</system-reminder>";

export const CUT_OFF_CALL_RESULT = "Not run: the response stopped at the output limit, so this call may be incomplete. Send it again if it is still needed, splitting it up if it is long (for example, write a large file in several steps).";

export const OUTPUT_LIMIT_ERROR = "The answer was cut off: the model kept reaching its output limit before finishing.";

export function continuePrompt(): { readonly message: Message; readonly origin: PromptOrigin } {
  return {
    message: { role: "user", content: [{ type: "text", text: CONTINUE_PROMPT }], timestamp: Date.now() },
    origin: { kind: "injection", injectorId: "output-limit", variant: "continue" },
  };
}

export function toolCallsOf(message: AssistantMessage): ToolCall[] {
  return message.content.filter((part): part is ToolCall => part.type === "toolCall");
}

/** The text of the answer `messages` ends on, with the pieces of a continued one put together. */
export function answerText(messages: readonly Message[]): string {
  let i = messages.findLastIndex((message) => message.role === "assistant");
  if (i < 0) return "";
  let text = textOf(messages[i] as AssistantMessage);
  while (i >= 2 && isContinuePrompt(messages[i - 1]!) && messages[i - 2]!.role === "assistant") {
    i -= 2;
    text = textOf(messages[i] as AssistantMessage) + text;
  }
  return text;
}

function isContinuePrompt(message: Message): boolean {
  if (message.role !== "user" || typeof message.content === "string" || message.content.length !== 1) return false;
  const part = message.content[0]!;
  return part.type === "text" && part.text === CONTINUE_PROMPT;
}

function textOf(message: AssistantMessage): string {
  return message.content.filter((part): part is TextContent => part.type === "text").map((part) => part.text).join("");
}
