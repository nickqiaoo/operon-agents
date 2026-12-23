/**
 * Runtime events → managed session events. The only place the two vocabularies meet, and it
 * runs on the worker: what is recorded in a session's history and broadcast to its streams is
 * already in the managed vocabulary.
 *
 * Only the root conversation (`main`) is translated. Subagent frames are the runtime's own
 * structure; their outcome reaches the root as the tool result of the call that delegated.
 */
import { waitId } from "./tasks.ts";
import { createHash, randomUUID } from "node:crypto";
import type { AgentEvent, PendingRunInterrupt } from "operon-agents";
import type { ManagedEventResource, ManagedModelUsage, ManagedOutputEvent, ManagedSessionError, ManagedStreamEvent, TextBlock } from "../protocol/types.ts";

/** Keep the diagnostic for event consumers. The terminal event is sufficient on its own. */
export function failedTurn(id: string, error: ManagedSessionError, errorId = id + "_error"): ManagedEventResource[] {
  return [
    { type: "session.error", id: errorId, processed_at: null, error },
    { type: "session.status_idle", id, processed_at: null, stop_reason: { type: "end_turn", outcome: "failed", error } },
  ];
}

/**
 * The id of the `agent.tool_use` / `agent.custom_tool_use` event a paused call blocks on.
 * Derived from the interrupt, so any worker — including one that reopened the session after
 * a crash — names the same call the same way, and a `user.tool_confirmation` for it resolves.
 */
export function blockingEventId(pending: Pick<PendingRunInterrupt, "approvalId">): string {
  return `sevt_${pending.approvalId}`;
}

/** A tool can suspend itself to obtain approval for a nested call. Other input stays custom. */
function nestedApproval(item: PendingRunInterrupt) {
  if (item.kind !== "input" || item.request.kind !== "approval") return;
  const prompt = item.request.display;
  if (!prompt || typeof prompt !== "object"
    || !("toolCallId" in prompt) || typeof prompt.toolCallId !== "string"
    || !("toolName" in prompt) || typeof prompt.toolName !== "string"
    || !("approvalRule" in prompt) || typeof prompt.approvalRule !== "string") return;
  return { toolCallId: prompt.toolCallId, toolName: prompt.toolName };
}

export function requiresConfirmation(item: PendingRunInterrupt): boolean {
  return item.kind === "approval" || nestedApproval(item) !== undefined;
}

export function blockingEvent(item: PendingRunInterrupt, id: string): ManagedEventResource {
  const nested = nestedApproval(item);
  if (item.kind === "input" && !nested) {
    return { id, processed_at: null, type: "agent.custom_tool_use", name: item.toolName, input: item.request };
  }
  return {
    id, processed_at: null, type: "agent.tool_use", evaluated_permission: "ask",
    name: nested?.toolName ?? item.toolName,
    input: item.kind === "approval" ? item.display ?? null : item.request.display,
  };
}

export class ManagedEventTranslator {
  /** toolCallId → id of the `agent.tool_use` event that announced it. */
  private readonly toolUses = new Map<string, string>();
  private turnOpen = false;
  /** An idle wake also reports its rejected promise after the terminal turn event. */
  private reportedFailure?: string;
  /** A failed turn whose reason has not arrived yet: its idle waits for the `error` event. */
  private failedId?: string;
  /**
   * The `agent.message` being previewed: its id is chosen at the first delta, because the
   * preview has to name the event before the message exists. `index` is the text block the
   * deltas are filling, counted the way `agent.message.content` counts (non-empty text only).
   */
  private preview: { readonly id: string; index: number } | undefined;
  /**
   * The model request in flight: the id of its `span.model_request_start`. One per attempt — a
   * step retried inside the same step (`turn.step.retrying`) is a new request.
   */
  private span: string | undefined;
  /** A retry ended the last request; the next model activity opens the next one. */
  private restart = false;
  /**
   * A request that succeeded ends after the message it produced, as in Claude — but the runtime
   * reports the step complete first, so its end waits for the message (or whatever comes next).
   */
  private heldEnd: ManagedEventResource | undefined;

  private turnId = "";
  private assistantId?: string;

  /** Resume a request whose start reached the managed log before the worker died. */
  restoreRequest(id: string): void { this.span = id; }

  /** The persisted assistant message is the stable identity of one tool batch. */
  private useId(callId: string) {
    return "sevt_tool_" + createHash("sha256").update(JSON.stringify([this.assistantId, callId])).digest("hex");
  }

  private readonly calls = new Map<string, { name: string; arguments: unknown }>();

  /** Recover only the tool batch crossing the cursor, without rerunning any call. */
  seedCalls(event: Extract<AgentEvent, { type: "message.appended" }>): void {
    if (event.message.role !== "assistant") return;
    this.assistantId = event.eventId;
    this.calls.clear();
    for (const part of event.message.content) if (part.type === "toolCall") this.calls.set(part.id, part);
  }

  // A parent may be resumed by another worker when one of its nested calls needs approval.
  private parentUseId(callId: string) {
    return "sevt_agent_" + createHash("sha256").update(JSON.stringify([this.turnId, callId])).digest("hex");
  }

  /** A session reopened while paused: its calls were announced by a previous worker. */
  seed(pending: readonly PendingRunInterrupt[]): void {
    for (const item of pending) {
      this.turnId = item.turnId;
      const nested = nestedApproval(item);
      if (nested) this.toolUses.set(nested.toolCallId, blockingEventId(item));
      this.toolUses.set(item.toolCallId, waitId(item) || nested ? this.parentUseId(item.toolCallId) : blockingEventId(item));
    }
  }

  /**
   * Persisted events come back with `processed_at: null`; previews (`event_start` /
   * `event_delta`) come back too, in order, and are the caller's to keep out of the history.
   */
  translate(event: AgentEvent, replayed?: ReadonlySet<string>): ManagedStreamEvent[] {
    if (event.address !== undefined && event.address !== "main") return [];
    const out: ManagedStreamEvent[] = [];
    const emit = (id: string, body: ManagedOutputEvent): void => {
      out.push({ ...body, id, processed_at: null } as ManagedEventResource);
    };
    const openSpan = (id: string): void => {
      this.span = id;
      this.restart = false;
      emit(id, { type: "span.model_request_start" });
    };
    const endSpan = (isError: boolean, usage: ManagedModelUsage | null): ManagedEventResource | undefined => {
      const start = this.span;
      this.span = undefined;
      if (start === undefined) return undefined;
      return { type: "span.model_request_end", id: `${start}_end`, processed_at: null, model_request_start_id: start, is_error: isError, model_usage: usage };
    };
    const closeSpan = (): void => {
      const end = endSpan(true, null);
      if (end !== undefined) out.push(end);
    };
    const releaseEnd = (): void => {
      if (this.heldEnd !== undefined) out.push(this.heldEnd);
      this.heldEnd = undefined;
    };
    // ── Model requests: `span.model_request_start` / `span.model_request_end` ──
    const assistantMessage = event.type === "message.appended" && event.message.role === "assistant";
    // Anything but the message means the message is not coming: the held end goes out first.
    if (!assistantMessage) releaseEnd();
    switch (event.type) {
      case "turn.step.started":
        this.turnId = event.turnId;
        closeSpan();
        openSpan(event.eventId);
        break;
      case "assistant.delta":
      case "thinking.delta":
      case "tool.call.delta":
      case "turn.step.completed":
        if (this.span === undefined && this.restart) openSpan(`sevt_${randomUUID().replaceAll("-", "")}`);
        break;
      case "turn.step.retrying":
        // The request failed; another follows — in this step, or in a re-run that starts anew.
        closeSpan();
        this.restart = true;
        break;
      case "turn.step.interrupted":
      case "turn.ended":
      case "turn.paused":
        closeSpan();
        this.restart = false;
        break;
      default:
        break;
    }
    if (event.type === "turn.step.completed") {
      this.heldEnd = endSpan(event.finishReason === "error", usageOf(event.usage));
    }
    switch (event.type) {
      case "assistant.delta": {
        if (event.delta === "") break;
        if (this.preview === undefined) {
          this.preview = { id: this.span ? this.span + "_message" : `sevt_${randomUUID().replaceAll("-", "")}`, index: 0 };
          out.push({ type: "event_start", event: { type: "agent.message", id: this.preview.id } });
        }
        out.push({
          type: "event_delta",
          event_id: this.preview.id,
          delta: { type: "content_delta", index: this.preview.index, content: { type: "text", text: event.delta } },
        });
        break;
      }
      case "content.part":
        // A text block closed; the next deltas fill the next one. Empty blocks are not in the
        // message's content, so they do not take an index.
        if (this.preview !== undefined && event.part.type === "text" && event.part.text !== "") this.preview.index += 1;
        break;
      case "turn.step.reset":
        // The attempt that produced the preview was discarded; its text is not a prefix of what
        // comes next. The retry previews under a new id, and this one is never reconciled.
        this.preview = undefined;
        break;
      case "turn.started":
        this.turnId = event.turnId;
        this.reportedFailure = undefined;
        this.turnOpen = true;
        this.preview = undefined;
        emit(event.eventId, { type: "session.status_running" });
        break;
      case "turn.ended":
        this.turnOpen = false;
        this.preview = undefined;
        out.push(...this.takeFailedIdle());
        if (event.reason !== "failed") {
          emit(event.eventId, { type: "session.status_idle", stop_reason: { type: "end_turn", outcome: event.reason } });
        } else if (event.error !== undefined) {
          this.reportedFailure = event.error;
          out.push(...failedTurn(event.eventId, { type: "execution_error", message: event.error }));
        } else if (replayed) {
          // Assembly closed an orphaned turn. There will be no live error on replay.
          out.push(...failedTurn(event.eventId, {
            type: "worker_lost", message: "the worker stopped before the turn finished",
          }, event.eventId + "_lost"));
        } else {
          // The reason can follow as a live error after the turn ends.
          this.failedId = event.eventId;
        }
        break;
      case "guardrail.blocked":
        // Rejected input is settled separately and may belong to a steer during another turn.
        if (event.stage === "input") break;
        closeSpan();
        this.turnOpen = false;
        this.preview = undefined;
        this.reportedFailure = event.message;
        out.push(...failedTurn(event.eventId, { type: "guardrail_blocked", message: event.message }));
        break;
      case "turn.paused": {
        this.turnOpen = false;
        this.preview = undefined;
        // An internal child wait has no public prompt. Its result still belongs
        // to the original parent call, including when we replay across the pause.
        this.seed(event.pending);
        const blocking: string[] = [];
        for (const item of event.pending) {
          // The live start can itself have been lost. Only its committed call
          // arguments and suspension are needed to reconstruct the parent.
          if (replayed && (waitId(item) || nestedApproval(item))) {
            const use = this.parentUseId(item.toolCallId);
            const call = this.calls.get(item.toolCallId);
            if (call && !replayed.has(use)) {
              emit(use, { type: "agent.tool_use", name: call.name, input: call.arguments, evaluated_permission: "allow" });
            }
          }
          if (waitId(item)) continue;
          const id = blockingEventId(item);
          blocking.push(id);
          out.push(blockingEvent(item, id));
        }
        if (!blocking.length) break;
        emit(event.eventId, { type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: blocking } });
        break;
      }
      case "message.appended": {
        // The core folds completed calls into the assistant and tool messages. Only
        // recovery reads those folds, live delivery uses tool.call.started / tool.result.
        if (replayed && event.message.role === "toolResult") {
          const result = event.message;
          const call = this.calls.get(result.toolCallId);
          const useId = this.toolUses.get(result.toolCallId) ?? this.useId(result.toolCallId);
          if (call && !replayed.has(useId) && !this.toolUses.has(result.toolCallId)) {
            emit(useId, { type: "agent.tool_use", name: call.name, input: call.arguments });
          }
          if (!replayed.has(useId + "_result")) emit(useId + "_result", {
            type: "agent.tool_result", tool_use_id: useId, content: result.content, is_error: result.isError,
          });
          this.toolUses.delete(result.toolCallId);
          break;
        }
        if (event.message.role !== "assistant") break;
        this.assistantId = event.eventId;
        if (replayed) {
          this.seedCalls(event);
          if (!this.span) openSpan(event.eventId + "_request");
          this.preview = { id: this.span + "_message", index: 0 };
          this.heldEnd = endSpan(event.message.stopReason === "error", usageOf(event.message.usage));
        }
        const content = (event.message.content as readonly { type: string; text?: string }[])
          .filter((part): part is TextBlock => part.type === "text" && typeof part.text === "string" && part.text !== "")
          .map((part) => ({ type: "text" as const, text: part.text }));
        // A previewed message keeps the id its preview announced.
        const id = this.preview?.id ?? event.eventId;
        this.preview = undefined;
        if (content.length > 0) emit(id, { type: "agent.message", content });
        releaseEnd();
        break;
      }
      case "tool.call.started": {
        // An approved call starting after a pause was announced when the session paused.
        if (this.toolUses.has(event.toolCallId)) break;
        const id = event.controlFlow && !event.parentToolCallId ? this.parentUseId(event.toolCallId)
          : this.assistantId && !event.parentToolCallId ? this.useId(event.toolCallId) : event.eventId;
        this.toolUses.set(event.toolCallId, id);
        emit(id, { type: "agent.tool_use", name: event.toolName, input: event.args, evaluated_permission: "allow" });
        break;
      }
      case "tool.result": {
        const useId = this.toolUses.get(event.toolCallId);
        emit(useId ? useId + "_result" : event.eventId, {
          type: "agent.tool_result",
          tool_use_id: useId ?? event.toolCallId,
          content: event.result.content,
          is_error: event.isError,
        });
        this.toolUses.delete(event.toolCallId);
        break;
      }
      case "error":
        // Inside a turn the failure is reported when the turn ends. Here: the reason for a
        // failed turn that ended without one, or a run that never opened a turn at all.
        if (this.turnOpen) break;
        if (this.failedId !== undefined) {
          out.push(...this.takeFailedIdle(event.message, event.eventId));
          break;
        }
        if (this.reportedFailure === event.message) {
          this.reportedFailure = undefined;
          break;
        }
        this.reportedFailure = undefined;
        emit(event.eventId, { type: "session.error", error: { type: "execution_error", message: event.message } });
        break;
      default:
        break;
    }
    // Output that is not the reason means none is coming: the held idle goes out ahead of it.
    if (this.failedId !== undefined && out.length > 0 && event.type !== "turn.ended") out.unshift(...this.takeFailedIdle());
    return out;
  }

  private takeFailedIdle(message = "Agent turn failed", errorId?: string): ManagedEventResource[] {
    const id = this.failedId;
    this.failedId = undefined;
    return id === undefined ? [] : failedTurn(id, { type: "execution_error", message }, errorId);
  }

  /** Events held back waiting for something that did not come; call when the run settles. */
  flush(): ManagedEventResource[] {
    const held = this.heldEnd ? [this.heldEnd] : [];
    this.heldEnd = undefined;
    return [...held, ...this.takeFailedIdle()];
  }
}

function usageOf(usage: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number } | undefined): ManagedModelUsage | null {
  if (usage === undefined) return null;
  return {
    input_tokens: usage.input,
    output_tokens: usage.output,
    cache_read_input_tokens: usage.cacheRead,
    cache_creation_input_tokens: usage.cacheWrite,
  };
}
