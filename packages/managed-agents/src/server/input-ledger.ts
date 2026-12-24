import type { ManagedInputResource } from "../protocol/types.ts";
import { outlivesInterrupt } from "./internal-events.ts";
import type { OutputChannel } from "./worker-lease.ts";
import type { InputOutcome } from "./work.ts";

/** What this holder has done with each input it pulled, until the table stops returning it. */
export class InputLedger {
  /** Messages handed to the Harness, by id, waiting to show up in the conversation. */
  readonly inFlight = new Map<string, ManagedInputResource>();
  /** Inputs acted on and waiting to settle, so a poll does not repeat them. */
  private readonly handled = new Set<string>();
  private readonly settled: string[] = [];
  private readonly output: OutputChannel;
  private readonly onLost: () => void;

  /** `onLost`: an acknowledgement could not be committed, so this holder must stop. */
  constructor(output: OutputChannel, onLost: () => void) {
    this.output = output;
    this.onLost = onLost;
  }

  has(event: ManagedInputResource): boolean { return this.handled.has(event.id); }
  handle(event: ManagedInputResource): void { this.handled.add(event.id); }

  /** Before each read: a settled input is no longer pending, so nothing can repeat it. */
  forgetSettled(): void {
    for (const id of this.settled.splice(0)) this.handled.delete(id);
  }

  /** Settle these at this point of the output. `ready` holds that place until it resolves. */
  ack(events: readonly ManagedInputResource[], outcome: InputOutcome = "consumed", ready?: Promise<void>): void {
    if (events.length === 0) return;
    void this.output.settle(events, outcome, ready).then(() => {
      for (const event of events) this.settled.push(event.id);
    }, this.onLost);
  }

  /** The conversation took this message, or dropped it. */
  delivered(id: string, outcome: InputOutcome): void {
    const message = this.inFlight.get(id);
    if (!message) return;
    this.inFlight.delete(id);
    this.ack([message], outcome);
  }

  /** None of the messages still in flight will reach the conversation. */
  abandonInFlight(outcome: InputOutcome): void {
    this.ack([...this.inFlight.values()], outcome);
    this.inFlight.clear();
  }

  /** The previous turn ended. Keep durable deliveries pending, even if we
   * had already handed them to the runtime but never saw their append. */
  interrupted(): void {
    for (const [id, event] of this.inFlight) {
      if (outlivesInterrupt(event)) {
        this.inFlight.delete(id);
        this.handled.delete(id);
      } else this.delivered(id, "discarded");
    }
  }
}
