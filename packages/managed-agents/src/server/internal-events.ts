/**
 * Events the managed layer sends itself, and how each is told apart from a client's.
 *
 * They travel through the same inbox as client input, in the client's vocabulary. The id prefix is
 * the only mark: a producer-assigned id makes a delivery idempotent, and no client can choose one
 * (public ids are always `sevt_…`). Every id is minted here and every question about one is
 * answered here, so memory, SQL and the driver cannot disagree on what an event is.
 */
import type { ManagedInputResource } from "../protocol/types.ts";
import type { InboxEntry } from "./inbox.ts";

const SPAWN = "spawn_";
const DONE = "done_";
const ASK = "ask_";
const ANSWER = "answer_";
const REFRESH = "refresh_";
const CHILD_SESSION = "child_";
const CHILD_REQUEST = "sevt_child_";
const REMOTE_REQUEST = "sevt_mcp_";

/** The first prompt of a child session. */
export const spawnId = (taskId: string): string => SPAWN + taskId;
/** A child's completion, sent to its parent. */
export const doneId = (taskId: string): string => DONE + taskId;
/** A child's questions, routed to the root that owns the public stream. */
export const askId = (digest: string): string => ASK + digest;
/** A client's answer, forwarded from the root to the child that asked. */
export const answerId = (eventId: string): string => ANSWER + eventId;
/** Time to poll a remote task again. */
export const refreshId = (at: number): string => REFRESH + at;
export const childSessionId = (key: string): string => CHILD_SESSION + key;
export const childRequestId = (taskId: string, eventId: string): string => CHILD_REQUEST + taskId + "_" + eventId;
export const remoteRequestId = (digest: string): string => REMOTE_REQUEST + digest;

export const isChildSession = (sessionId: string): boolean => sessionId.startsWith(CHILD_SESSION);
export const isRemoteRequest = (eventId: string): boolean => eventId.startsWith(REMOTE_REQUEST);

/** Which child asked, and under what id the child itself knows the request. */
export function parseChildRequest(id: string): { readonly taskId: string; readonly eventId: string } | undefined {
  const match = /^sevt_child_(task_[a-f0-9]{32})_(sevt_.+)$/.exec(id);
  return match ? { taskId: match[1]!, eventId: match[2]! } : undefined;
}

type Event = Pick<ManagedInputResource, "id" | "type">;

export function isChildQuestion<E extends Event>(event: E): event is E & { type: "external.message" } {
  return event.type === "external.message" && event.id.startsWith(ASK);
}

/** A FOREGROUND child finished: its parent is paused on exactly this. A background child's
 * completion is an ordinary message, and waits its turn like one. */
export function isChildCompletion<E extends Event>(event: E): event is E & { type: "external.wake" } {
  return event.type === "external.wake" && event.id.startsWith(DONE);
}

/**
 * A stop ends the main agent's turn, not the work it left running. What that work sent, or still
 * waits for, stays: each is delivered only once, so a child's result would be lost for good and its
 * question never answered.
 */
export function outlivesInterrupt(event: ManagedInputResource): boolean {
  switch (event.type) {
    case "external.wake": return true;
    case "user.message": return !!event.delegation;
    case "external.message": return event.id.startsWith(DONE) || isChildQuestion(event) ||
      event.source === "peer" || isReport(event.id);
    case "user.tool_confirmation": return parseChildRequest(event.tool_use_id) !== undefined;
    case "user.custom_tool_result":
      return parseChildRequest(event.custom_tool_use_id) !== undefined || isRemoteRequest(event.custom_tool_use_id);
    default: return false;
  }
}

/** The task a parent agent gave this child. A client's message reaches only a root session. */
export function isDelegatedPrompt<E extends Event>(event: E): event is E & { type: "user.message" } {
  return event.type === "user.message" && event.id.startsWith(SPAWN);
}

/** Input that can advance a session waiting on someone, so it must pass queued messages. */
export function isControlEvent(event: Event): boolean {
  return event.type === "user.interrupt" || event.type === "user.tool_confirmation" ||
    event.type === "user.custom_tool_result" || isChildQuestion(event) || isChildCompletion(event);
}

/** {@link isControlEvent} over the `event_type` / `event_id` columns. Keep the two side by side. */
export const CONTROL_EVENT_SQL = `(
  event_type IN ('user.interrupt','user.tool_confirmation','user.custom_tool_result')
  OR (event_type = 'external.message' AND LEFT(event_id, ${ASK.length}) = '${ASK}')
  OR (event_type = 'external.wake' AND LEFT(event_id, ${DONE.length}) = '${DONE}'))`;

export function isControl(entries: readonly InboxEntry[]): boolean {
  return entries.some(entry => isControlEvent(entry.event));
}

/** A late notification from the managed layer is disposable once its root has been archived. */
export function isDisposable(entries: readonly InboxEntry[]): boolean {
  const event = entries.length === 1 ? entries[0]!.event : undefined;
  return (event?.type === "external.message" || event?.type === "external.wake") &&
    (isReport(event.id) || [ASK, DONE, REFRESH].some(prefix => event.id.startsWith(prefix)));
}

/** Deliveries whose producer chose the id: a repeat is a retry, not a conflict. */
export function isExternalDelivery(entries: readonly InboxEntry[]): boolean {
  const event = entries.length === 1 ? entries[0]!.event : undefined;
  switch (event?.type) {
    case "external.message":
    case "external.wake": return true;
    case "user.custom_tool_result":
    case "user.tool_confirmation": return event.id.startsWith(ANSWER);
    case "user.message": return isDelegatedPrompt(event) || !!event.delegation;
    default: return false;
  }
}

export function isReport(id: string): boolean {
  return id.startsWith("report_") || id.startsWith("silent_");
}

/** Only a genuinely new instruction or outside message can undo a stop. */
export function admissionEffect(entries: readonly InboxEntry[]) {
  let stopped: boolean | undefined;
  let wake: "always" | "unlessStopped" | "never" = "never";
  let peers = 0;
  for (const { event } of entries) {
    if (event.id.startsWith("silent_")) continue;
    if (event.type === "external.message" && event.id.startsWith(DONE)) {
      if (wake === "never") wake = "unlessStopped";
      continue;
    }
    wake = "always";
    if (event.type === "user.interrupt") stopped = true;
    if (event.type === "user.message" || event.type === "external.message" && !isChildQuestion(event)) stopped = false;
    if (event.type === "external.message" && event.source === "peer") peers++;
  }
  return { stopped, wake, peers };
}
