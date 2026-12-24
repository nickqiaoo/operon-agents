/**
 * `run()` — send a message and wait for the agent to be done with it.
 *
 * The protocol underneath is asynchronous and cannot be otherwise: a turn outlives any request,
 * survives the client disconnecting, and can be started by something that is not a client at all.
 * But "send this and tell me when it's finished" is what most callers actually want, and writing
 * that loop correctly is harder than it looks. The traps, in the order people hit them:
 *
 *  1. The stream is live-only, so it must be opened BEFORE the message is sent, or what happens
 *     in between is never seen.
 *  2. A session that was already busy goes idle at the end of the turn it was on. That idle is
 *     not ours. An input can be discarded before entering the conversation. Only an idle
 *     delivered after consumption belongs to us. A result cursor preserves this boundary
 *     across reconnects and missing broadcasts.
 *  3. A `requires_action` idle is not an ending. Treating it as one leaves the agent waiting
 *     forever for a confirmation nobody will send.
 *  4. Waiting forever is also wrong. Without a handler the correct move is to fail loudly, not
 *     to hang — a caller that cannot answer confirmations should learn that immediately.
 *
 * Anthropic's Managed Agents documentation devotes a section to warning about the same loop
 * ("Do not break on session.status_idle alone"). A hazard that needs its own documentation
 * section is one the library should absorb.
 */
import type { ManagedAgentsClient } from "./client.ts";
import { ManagedApiClientError } from "./errors.ts";
import { MAX_EVENTS_PER_REQUEST } from "../protocol/types.ts";
import type {
  ManagedEventResource,
  ManagedInputEvent,
  MessageMode,
  ManagedSessionError,
  ManagedSessionResource,
  TextBlock,
} from "../protocol/types.ts";

export interface RunInterruptRequest {
  readonly sessionId: string;
  /** Aborted when this caller stops waiting. The server keeps the request pending. */
  readonly signal: AbortSignal;
  /** The `agent.tool_use` / `agent.custom_tool_use` events the session is blocked on. */
  readonly pending: readonly ManagedEventResource[];
}

export interface RunOptions {
  readonly mode?: MessageMode;
  /**
   * Answer what the session is blocked on: return the `user.tool_confirmation` /
   * `user.custom_tool_result` events to send, one per pending event.
   *
   * Omitting it is a statement that this caller never expects to be asked. If the agent does ask,
   * `run` rejects rather than waiting — a hang here is indistinguishable from a slow model, and
   * would be diagnosed hours later.
   */
  readonly onInterrupt?: (request: RunInterruptRequest) => Promise<readonly ManagedInputEvent[]>;
  /** Observe events as they arrive. Purely informational; `run` handles control flow. */
  readonly onEvent?: (event: ManagedEventResource) => void;
  readonly signal?: AbortSignal;
  /** Give up after this long with no terminal state. Off by default. */
  readonly timeoutMs?: number;
}

export interface RunResult {
  readonly sessionId: string;
  /** Every event seen while running, in arrival order. */
  readonly events: readonly ManagedEventResource[];
  /** The last agent text, when the run produced any. */
  readonly output?: string;
  /** How many times the session was unblocked along the way. */
  readonly interruptionsAnswered: number;
  readonly session: ManagedSessionResource;
}

export class RunInterruptedError extends Error {
  readonly sessionId: string;
  readonly pending: readonly ManagedEventResource[];

  constructor(sessionId: string, pending: readonly ManagedEventResource[]) {
    super(
      `session "${sessionId}" is waiting for a reply. Return an answer for each pending request ` +
        `from onInterrupt, or use the event stream directly.`,
    );
    this.name = "RunInterruptedError";
    this.sessionId = sessionId;
    this.pending = pending;
  }
}

export class RunCancelledError extends Error {
  readonly sessionId: string;
  readonly inputId: string;
  readonly phase: "input" | "execution";

  constructor(sessionId: string, inputId: string, phase: "input" | "execution" = "input") {
    super(phase === "input"
      ? `Input "${inputId}" was cancelled before session "${sessionId}" consumed it`
      : `Session "${sessionId}" cancelled the turn processing input "${inputId}"`);
    this.name = "RunCancelledError";
    this.sessionId = sessionId;
    this.inputId = inputId;
    this.phase = phase;
  }
}

/** The input entered the conversation, but its turn ended in failure. */
export class RunExecutionError extends Error {
  readonly sessionId: string;
  readonly inputId: string;
  readonly error: ManagedSessionError;

  constructor(sessionId: string, inputId: string, error: ManagedSessionError) {
    super(error.message);
    this.name = "RunExecutionError";
    this.sessionId = sessionId;
    this.inputId = inputId;
    this.error = error;
  }
}

export class RunInputFailedError extends Error {
  readonly sessionId: string;
  readonly inputId: string;

  constructor(sessionId: string, inputId: string) {
    super(`Session "${sessionId}" failed to consume input "${inputId}"`);
    this.name = "RunInputFailedError";
    this.sessionId = sessionId;
    this.inputId = inputId;
  }
}

export class RunTimeoutError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string, timeoutMs: number) {
    super(`session "${sessionId}" did not finish within ${String(timeoutMs)}ms`);
    this.name = "RunTimeoutError";
    this.sessionId = sessionId;
  }
}

/** Keep only one outstanding stream read, even when a model stays silent for minutes.
 * A quiet interval is a hint to check durable progress, never a reason to resend. */
async function* notifications(
  iterator: AsyncIterator<ManagedEventResource>, signal: AbortSignal, quietMs?: () => number,
): AsyncGenerator<ManagedEventResource | undefined> {
  while (!signal.aborted) {
    if (quietMs === undefined) {
      const next = await iterator.next();
      if (next.done) return;
      yield next.value;
      continue;
    }
    let wake: (() => void) | undefined;
    let outcome: IteratorResult<ManagedEventResource> | { error: unknown } | undefined;
    void iterator.next().then(
      next => { outcome = next; wake?.(); },
      error => { outcome = { error }; wake?.(); },
    );
    while (!outcome && !signal.aborted) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, quietMs());
        wake = () => { clearTimeout(timer); resolve(); };
      });
      if (!outcome && !signal.aborted) yield undefined;
    }
    if (!outcome) return;
    if ("error" in outcome) throw outcome.error;
    if (outcome.done) return;
    yield outcome.value;
  }
}

/** Advance through the durable suffix once. The last partially filled page can
 * grow while the client waits for a reply or answers a requires_action idle. */
async function* resultEvents(
  client: ManagedAgentsClient, sessionId: string, iterator: AsyncIterator<ManagedEventResource>,
  signal: AbortSignal, resultPage: string | undefined, quietMs: number, maxQuietMs: number, observe: (e: ManagedEventResource) => void,
): AsyncGenerator<ManagedEventResource> {
  let page = resultPage;
  let offset = 0;
  // The check covers a lost notification. As long as the stream delivers, ask less and less often;
  // progress it did not announce means it does not, and brings the short interval back.
  let wait = quietMs;
  let announced = false;
  let checkAt = performance.now() + wait;
  for await (const live of notifications(iterator, signal, page ? () => Math.max(1, checkAt - performance.now()) : undefined)) {
    if (live) announced = true;
    if (!page) {
      if (live) yield live;
      continue;
    }
    // SSE can contain raw history from a reconnect. Only the result page
    // decides when an idle can complete a turn, including a resident session.
    if (live && live.type !== "session.status_idle") {
      observe(live);
      if (live.type === "user.message" && (live.disposition === "discarded" || live.disposition === "failed")) yield live;
      // An unrelated stream of live events must not postpone recovery forever.
      if (performance.now() < checkAt) continue;
    }
    let advanced = false;
    try {
      while (!signal.aborted) {
        const history = await client.sessions.events.list(sessionId, { page, signal });
        while (offset < history.data.length) { advanced = true; yield history.data[offset++]!; }
        if (!history.next_page) break;
        page = history.next_page;
        offset = 0;
      }
    } catch (error) {
      // A dropped connection can affect both SSE and the history GET. Keep our
      // offset until the next notification. Never repeat a send or an approval.
      const transient = error instanceof ManagedApiClientError ? error.status >= 500 : error instanceof TypeError;
      if (!transient || signal.aborted) throw error;
    } finally {
      wait = advanced && !announced ? quietMs : Math.min(maxQuietMs, wait * 2);
      announced = false;
      checkAt = performance.now() + wait;
    }
  }
}

/** A callback may ignore the signal. Stop waiting either way and never send a late reply. */
async function answerInterrupt(handler: NonNullable<RunOptions["onInterrupt"]>, request: RunInterruptRequest) {
  const { signal } = request;
  signal.throwIfAborted();
  let abort!: () => void;
  try {
    return await new Promise<readonly ManagedInputEvent[]>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      Promise.resolve(handler(request)).then(resolve, reject);
    });
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function run(
  client: ManagedAgentsClient,
  sessionId: string,
  input: string | readonly TextBlock[],
  options: RunOptions = {},
): Promise<RunResult> {
  const content = typeof input === "string" ? [{ type: "text" as const, text: input }] : input;
  const controller = new AbortController();
  const abort = (): void => controller.abort(options.signal?.reason);
  options.signal?.throwIfAborted();
  options.signal?.addEventListener("abort", abort, { once: true });
  const { timeoutMs } = options;
  const timer = timeoutMs === undefined ? undefined
    : setTimeout(() => controller.abort(new RunTimeoutError(sessionId, timeoutMs)), timeoutMs);

  const events: ManagedEventResource[] = [];
  const seen = new Map<string, ManagedEventResource>();
  const observe = (event: ManagedEventResource) => {
    const prior = seen.get(event.id);
    if (prior && (prior.processed_at !== null || event.processed_at === null)) return;
    events.push(event);
    seen.set(event.id, event);
    options.onEvent?.(event);
  };
  let interruptionsAnswered = 0;
  let output: string | undefined;
  let iterator: AsyncIterator<ManagedEventResource> | undefined;
  const { signal } = controller;
  try {
    // Trap 1: subscribe first, then send.
    const stream = await client.sessions.events.stream(sessionId, { signal });
    iterator = stream[Symbol.asyncIterator]();
    const sent = await client.sessions.events.send(sessionId, { events: [{ type: "user.message", content, ...(options.mode && { mode: options.mode }) }] }, { signal });
    const messageId = sent.data[0]!.id;
    const quietMs = Math.max(50, Math.min(2500, (options.timeoutMs ?? 10_000) / 4));
    const maxQuietMs = Math.max(quietMs, Math.min(30_000, (options.timeoutMs ?? 120_000) / 4));
    let ours = false;
    for await (const event of resultEvents(client, sessionId, iterator, signal, sent.result_page, quietMs, maxQuietMs, observe)) {
      observe(event);
      // Trap 2: only after our message is in the conversation does an idle mean us.
      if (event.id === messageId && event.type === "user.message" && event.processed_at !== null) {
        if (event.disposition === "discarded") throw new RunCancelledError(sessionId, messageId);
        if (event.disposition === "failed") throw new RunInputFailedError(sessionId, messageId);
        ours = true;
        continue;
      }
      if (!ours) continue;
      if (event.type === "agent.message") {
        const text = event.content.map((block) => block.text).join("");
        if (text !== "") output = text;
        continue;
      }
      if (event.type !== "session.status_idle") continue;
      if (event.stop_reason.type === "end_turn") {
        // A worker can report a transient session.error and then successfully retry.
        // Only the durable outcome of this turn can reject an already consumed input.
        if (event.stop_reason.outcome === "failed") throw new RunExecutionError(sessionId, messageId, event.stop_reason.error);
        if (event.stop_reason.outcome === "cancelled") throw new RunCancelledError(sessionId, messageId, "execution");
        const session = await client.sessions.retrieve(sessionId, { signal });
        return { sessionId, events, ...(output !== undefined ? { output } : {}), interruptionsAnswered, session };
      }
      // Traps 3 and 4: blocked is not done, and an unanswerable block fails now.
      const pending = event.stop_reason.event_ids.map((id) => seen.get(id)).filter((e): e is ManagedEventResource => e !== undefined);
      if (options.onInterrupt === undefined) throw new RunInterruptedError(sessionId, pending);
      const answers = await answerInterrupt(options.onInterrupt, { sessionId, pending, signal });
      // One logical pause may span multiple deliveries. Preserve order and
      // stop at the first failure, leaving already accepted answers durable.
      if (answers.length === 0) throw new RunInterruptedError(sessionId, pending);
      for (let i = 0; i < answers.length; i += MAX_EVENTS_PER_REQUEST) {
        signal.throwIfAborted();
        const events = answers.slice(i, i + MAX_EVENTS_PER_REQUEST);
        await client.sessions.events.send(sessionId, { events }, { signal });
      }
      interruptionsAnswered += 1;
    }
    throw new Error(`the event stream for session "${sessionId}" ended before the run did`);
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
    controller.abort();
    await iterator?.return?.(undefined).catch(() => undefined);
  }
}
