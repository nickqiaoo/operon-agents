/**
 * The inbox: events a client sent that no worker has dealt with yet.
 *
 * It belongs to the managed layer alone. The API persists what the client sent, in the client's
 * vocabulary, and nothing else; it never writes into the framework's journal and never shapes a
 * record the runtime would recognise. A worker holding the session pulls the inbox and hands
 * each entry to the Harness through its public interface (`steerTo`, `respond`, `cancel`).
 *
 * An entry stays pending until it is PROCESSED, which is decided by its kind:
 *  - `external.wake`: once refresh work has reached a safe release point.
 *  - `external.message` / `user.message`: once it is in the conversation (a `message.appended` carrying its id as
 *    `origin.steerId`), or once the runtime dropped it (`steer.discarded`). Being pulled, or
 *    being on the Harness's in-memory queue, is not enough — a worker can die holding either.
 *  - `user.interrupt`: once the run it stopped has settled. Messages accepted before it that
 *    never reached the conversation are discarded except for retained cross-session work and background results.
 *  - `user.tool_confirmation` / `user.custom_tool_result`: once the resumed run settles.
 *    Late replies and replies superseded by a newer valid answer settle immediately.
 */
import type { ManagedInputResource } from "../protocol/types.ts";
import { ManagedConflictError } from "./errors.ts";

export const INBOX_LIMIT = 64;

export interface InboxQuery {
  readonly limit: number;
  readonly after?: string;
  /** Control replies and child notifications must pass queued messages at a pause. */
  readonly kind?: "control" | "interrupt" | "ready" | "steer";
}

export interface InboxEntry {
  /** Pending peer message limit. Concurrent sends can exceed it. */
  readonly capacity?: number;
  /** Only the first entry of a keyed batch carries this private receipt. */
  readonly delivery?: { readonly digest: string; readonly count: number };
  /** Opaque position, present on bounded reads. */
  readonly sequence?: string;
  readonly event: ManagedInputResource;
  /** When the API accepted it, epoch ms. Bounds how far back recovery looks for it. */
  readonly acceptedAt: number;
}

export function checkDelivery(expected: NonNullable<InboxEntry["delivery"]>, saved?: InboxEntry["delivery"]): void {
  if (saved?.digest !== expected.digest || saved.count !== expected.count) {
    throw new ManagedConflictError("Idempotency key already used for a different batch");
  }
}
