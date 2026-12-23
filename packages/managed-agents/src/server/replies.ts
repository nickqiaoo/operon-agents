/** Matching what a client sent to the calls a paused session is waiting on. */
import type { ApprovalResponse } from "operon-agents/advanced";
import type { InterruptAnswer, PendingRunInterrupt } from "operon-agents";
import type { ManagedInputResource } from "../protocol/types.ts";
import { isChildCompletion } from "./internal-events.ts";
import { waitId } from "./tasks.ts";
import { blockingEventId, requiresConfirmation } from "./wire-events.ts";

export type ReplyIndex = ReadonlyMap<string, { readonly type: ManagedInputResource["type"]; readonly item: PendingRunInterrupt }>;

type ToolReply = Extract<ManagedInputResource, { type: "user.tool_confirmation" | "user.custom_tool_result" }>;

export function isToolReply(event: ManagedInputResource): event is ToolReply {
  return event.type === "user.tool_confirmation" || event.type === "user.custom_tool_result";
}

/** The id of the blocking event a reply names. */
export function replyTarget(event: ToolReply): string {
  return event.type === "user.tool_confirmation" ? event.tool_use_id : event.custom_tool_use_id;
}

/** The text of a `user.custom_tool_result`. */
export function resultText(event: Extract<ToolReply, { type: "user.custom_tool_result" }>): string {
  return event.content.map((block) => block.text).join("\n");
}

export function indexReplies(waiting: readonly PendingRunInterrupt[]): ReplyIndex {
  return new Map(waiting.map((item) => {
    const child = waitId(item);
    const type = child ? "external.wake" : requiresConfirmation(item) ? "user.tool_confirmation" : "user.custom_tool_result";
    return [child ?? blockingEventId(item), { type, item }];
  }));
}

export function matchReply(index: ReplyIndex | undefined, event: ManagedInputResource): PendingRunInterrupt | undefined {
  const target = isToolReply(event) ? replyTarget(event) : isChildCompletion(event) ? event.event_id : undefined;
  const match = target ? index?.get(target) : undefined;
  return match?.type === event.type ? match.item : undefined;
}

/** A client's reply as the answer the paused call expects. */
export function answerTo(item: PendingRunInterrupt, event: ToolReply): InterruptAnswer {
  if (event.type === "user.custom_tool_result") return { kind: "input", data: inputAnswer(item, resultText(event)) };
  const answer: ApprovalResponse = {
    decision: event.result === "allow" ? "approved" : "rejected",
    ...(event.deny_message !== undefined ? { feedback: event.deny_message } : {}),
  };
  return item.kind === "approval" ? { kind: "approval", ...answer } : { kind: "input", data: answer };
}

/**
 * The result is text, as in Claude; a call suspended on questions (`AskUserQuestion`:
 * `display.questions`) expects answers keyed by question, so the text answers each of them, marked
 * freeform so the model reads it as prose. Anything else gets the text as it is.
 */
function inputAnswer(item: PendingRunInterrupt, text: string): unknown {
  if (item.kind !== "input") return text;
  const questions = (item.request.display as { readonly questions?: unknown } | undefined)?.questions;
  if (!Array.isArray(questions)) return text;
  const asked = questions
    .map((question: unknown) => (question as { readonly question?: unknown } | null)?.question)
    .filter((question): question is string => typeof question === "string");
  if (asked.length === 0) return text;
  return { answers: Object.fromEntries(asked.map((question) => [question, text])), method: "freeform" };
}
