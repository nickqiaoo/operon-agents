import type { AgentEvent, HarnessSession, PendingRunInterrupt } from "operon-agents";
import type { ManagedEventResource } from "../protocol/types.ts";
import type { InputLedger } from "./input-ledger.ts";
import { steerOutcome } from "./recovery.ts";
import { remoteRequests } from "./remote-requests.ts";
import { waitId } from "./tasks.ts";
import { ManagedEventTranslator } from "./wire-events.ts";
import type { OutputChannel } from "./worker-lease.ts";
import type { RestingState, SessionWork } from "./work.ts";

function onMain(event: { readonly address?: string }): boolean {
  return (event.address ?? "main") === "main";
}

/** What the session tells its clients: runtime events as managed ones, and how each turn ended. */
export class TurnOutput {
  readonly translator = new ManagedEventTranslator();
  /** How the last turn failed or was stopped, for whoever is waiting on this session's result. */
  failure?: string;
  abortReason?: string;
  private deferredIdle?: { readonly event: ManagedEventResource; readonly cursor?: string };
  private repliedToRemote = false;
  private readonly session: HarnessSession<any>;
  private readonly work: SessionWork;
  private readonly output: OutputChannel;
  private readonly ledger: InputLedger;
  private readonly beforeIdle: () => void;

  /** `beforeIdle` runs just before an idle is queued, to put what it unblocks ahead of it. */
  constructor(session: HarnessSession<any>, work: SessionWork, output: OutputChannel, ledger: InputLedger, beforeIdle: () => void) {
    this.session = session;
    this.work = work;
    this.output = output;
    this.ledger = ledger;
    this.beforeIdle = beforeIdle;
  }

  observe(event: AgentEvent, cursor?: string, replayed?: ReadonlySet<string>): void {
    this.trackTurn(event);
    const batch = this.translator.translate(event, replayed);
    // run() stops reading at end_turn. Let the first remote task read finish
    // before choosing between end_turn and a form on the very same turn.
    const last = batch.at(-1);
    if (last?.type === "session.status_idle" && last.stop_reason.type === "end_turn" && last.stop_reason.outcome === "completed" &&
        this.session.background?.remoteOnly && this.session.background.list(true).some(job => job.kind === "mcp")) {
      this.deferredIdle = { event: last, cursor };
      cursor = undefined;
      batch.pop();
    }
    if (batch.length) {
      if (batch.some(managed => managed.type === "session.status_idle")) this.beforeIdle();
      this.output.emitBatch(batch, cursor);
    }
    const settled = steerOutcome(event);
    if (settled) this.ledger.delivered(settled.id, settled.outcome);
  }

  private trackTurn(event: AgentEvent): void {
    if (event.type === "guardrail.blocked" && onMain(event)) this.failure = "Child blocked by guardrail " + event.guardrail;
    if (event.type === "turn.ended" && onMain(event)) {
      if (event.reason === "failed") this.failure = event.error ?? "Agent failed";
      if (event.reason === "cancelled") this.abortReason = "Cancelled";
    }
    if (event.type === "turn.started" && onMain(event)) {
      this.failure = undefined;
      this.repliedToRemote = false;
      this.publishDeferredIdle();
    }
  }

  /** The client answered a remote task: the session is owed an idle even if no turn follows. */
  noteRemoteReply(): void { this.repliedToRemote = true; }

  /** Ask for these, unless the last thing the client heard is that very question. */
  async publishRequests(requests: readonly ManagedEventResource[], cursor?: string): Promise<void> {
    const latest = await this.work.latestStatus(this.session.id);
    const ids = requests.map(r => r.id);
    if (latest?.type === "session.status_idle" && latest.stop_reason.type === "requires_action" &&
        JSON.stringify(latest.stop_reason.event_ids) === JSON.stringify(ids)) return;
    this.output.requestInput(requests, "sevt_" + crypto.randomUUID(), cursor);
    await this.output.flush();
  }

  /** Whatever the client still has to hear before this holder lets the session go. */
  async publishResting(): Promise<void> {
    const requests = remoteRequests(this.session);
    if (requests.length) await this.publishRequests(requests.map(r => r.event), this.deferredIdle?.cursor);
    else if (this.deferredIdle) this.publishDeferredIdle();
    else if (this.repliedToRemote && this.session.status.state === "idle") {
      // The reply was submitted, but the remote job may still be working.
      this.output.emit({ type: "session.status_idle", id: "sevt_" + crypto.randomUUID(),
        processed_at: null, stop_reason: { type: "end_turn", outcome: "completed" } });
    }
    await this.output.flush();
  }

  /** Publish what the translator was holding for a later event. */
  async flush(): Promise<void> {
    this.output.emitBatch(this.translator.flush());
    await this.output.flush();
  }

  /** Human prompts, including remote MCP requests, take priority over child waits.
   * A cancelled child with no published status leaves its existing state intact. */
  restingState(pending?: readonly PendingRunInterrupt[]): RestingState | undefined {
    if (this.output.lastStopReason === "requires_action" || pending?.some(p => !waitId(p))) return "waiting_input";
    if (pending) return "waiting_child";
    return this.output.lastStopReason === "end_turn" ? "idle" : undefined;
  }

  private publishDeferredIdle(): void {
    if (!this.deferredIdle) return;
    this.output.emitBatch([this.deferredIdle.event], this.deferredIdle.cursor);
    this.deferredIdle = undefined;
  }
}
