/**
 * `run()` over a real server: the synchronous shape on top of an asynchronous protocol.
 *
 * What matters here is the failure modes it absorbs, not the happy path. A caller writing this
 * loop by hand has to open the stream before sending, ignore an idle that belongs to someone
 * else's turn, notice that `requires_action` is not an ending, and refuse to wait forever when
 * it cannot answer. Each check below is one of those.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Agent, createHarness, LocalEnvironment } from "operon-agents";
import { askUserQuestionTool, DiskSessionRepository } from "operon-agents/advanced";
import { fauxAssistantMessage, fauxText, fauxToolCall, registerFauxProvider } from "./faux.ts";
import {
  allowAllRequests,
  createManagedHttpServer,
  MemoryEventBroadcaster,
  MemoryManagedSessionStore,
  MemorySessionWork,
  SessionService,
  SessionWorker,
  StaticEnvironmentRegistry,
} from "../src/server/index.ts";
import { ManagedAgentsClient, run, RunCancelledError, RunExecutionError, RunInputFailedError, RunInterruptedError, RunTimeoutError } from "../src/client/index.ts";
import type { ManagedEventResource } from "../src/protocol/types.ts";

const checks: Array<[string, boolean]> = [];
function check(label: string, ok: boolean): void {
  checks.push([label, ok]);
  console.log(ok ? `✅ ${label}` : `❌ ${label}`);
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "client-run-"));
  const work = join(root, "work");
  mkdirSync(work);
  const faux = registerFauxProvider();

  const repository = new DiskSessionRepository(join(root, "sessions"));
  const metadataStore = new MemoryManagedSessionStore();
  const environments = new StaticEnvironmentRegistry({ workspace: { workDir: work } });
  const harness = createHarness({
    infrastructure: () => ({ sessionRepository: repository, environment: new LocalEnvironment(work) }),
    ...faux.harnessModel(),
    config: { eventPublication: "committed", defaults: { ...faux.harnessModel().config.defaults, permission: { mode: "manual" } } }
  });
  const sessionWork = new MemorySessionWork();
  const broadcaster = new MemoryEventBroadcaster();
  const errors: unknown[] = [];
  let releaseDelay = 0;
  let retry = true;
  let model = "obsolete/model";
  const worker = new SessionWorker({
    profile: "single-tenant", harness, metadataStore, environments, work: sessionWork, broadcaster,
    agents: { resolve: ref => {
      if (ref.id === "retry-once" && retry) { retry = false; throw new Error("transient startup error"); }
      if (ref.id === "questions") return {
        bindings: { agent: new Agent({ name: "main", model, tools: [askUserQuestionTool] }) },
      };
      return { bindings: { release: async () => { if (releaseDelay) await delay(releaseDelay); } } };
    } },
    claimIntervalMs: 20, inputPollIntervalMs: 20, onError: error => errors.push(error),
  });
  const service = new SessionService({ work: sessionWork, metadataStore, broadcaster });
  const managed = createManagedHttpServer({ service, authorize: allowAllRequests, heartbeatMs: 50 });
  await managed.listen(0, "127.0.0.1");
  const address = managed.server.address();
  if (address === null || typeof address === "string") throw new Error("expected TCP address");
  const baseUrl = `http://127.0.0.1:${String(address.port)}/v1`;
  const client = new ManagedAgentsClient({ baseUrl });

  try {
    // Interrupt a queued send before a worker has touched it, then start a
    // second request. The first caller must never handle the second prompt.
    const queued = await client.sessions.create({ agent: "default", environment_id: "workspace" });
    let stalePrompts = 0;
    const first = run(client, queued.id, "cancel me", {
      timeoutMs: 3000, onInterrupt: async () => { stalePrompts++; throw new Error("stale prompt"); },
    }).then(() => "unexpected reply", (error: Error) => error.name);
    for (let i = 0; i < 200 && !(await sessionWork.pending(queued.id)).length; i++) await delay(10);
    await client.sessions.events.send(queued.id, { events: [{ type: "user.interrupt" }] });
    const startedAt = performance.now();
    await worker.start();
    // The run's own timeout bounds this wait, and settles it with a different error.
    const cancellation = await first;
    check(`run: a discarded message terminates without another turn (${cancellation} after ${String(Math.round(performance.now() - startedAt))}ms)`, cancellation === "RunCancelledError");
    faux.setResponses([fauxAssistantMessage(fauxToolCall("Write", { path: join(work, "later.txt"), content: "x" }), { stopReason: "toolUse" })]);
    const next = await run(client, queued.id, "needs permission", { timeoutMs: 4000 }).catch(error => error);
    check("run: a discarded caller cannot approve a later tool", next instanceof RunInterruptedError &&
      await first === "RunCancelledError" && stalePrompts === 0);

    // A consumed prompt can fail during setup, before a model request even starts.
    const setup = await client.sessions.create({ agent: "questions", environment_id: "workspace" });
    const old = run(client, setup.id, "bad model", {
      timeoutMs: 6000, onInterrupt: async () => { stalePrompts++; throw new Error("stale prompt"); },
    }).catch((error: unknown) => error);
    const early = await Promise.race([old, delay(2000, undefined, { ref: false })]);
    check("run: setup failures terminate the consumed message", early instanceof RunExecutionError &&
      early.error.type === "execution_error" && early.message.includes("obsolete/model"));
    model = faux.harnessModel().config.defaults.model;
    const questions = (count: number) => fauxAssistantMessage(Array.from({ length: count }, (_, i) =>
      fauxToolCall("AskUserQuestion", { questions: [{ question: "Q" + i, options: [{ label: "A" }, { label: "B" }] }] })),
    { stopReason: "toolUse" });
    faux.setResponses([questions(1)]);
    const later = await run(client, setup.id, "ask me", { timeoutMs: 4000 }).catch((error: unknown) => error);
    check("run: a failed caller cannot take the next prompt", later instanceof RunInterruptedError &&
      await old === early && stalePrompts === 0);

    for (const count of [50, 51, 72]) {
      const parallel = await client.sessions.create({ agent: "questions", environment_id: "workspace" });
      faux.setResponses([questions(count), fauxAssistantMessage("answered", { stopReason: "stop" })]);
      const calls: number[] = [];
      const reply = await run(client, parallel.id, "ask all", {
        timeoutMs: 6000,
        onInterrupt: async ({ pending }) => {
          calls.push(pending.length);
          return pending.map(e => ({ type: "user.custom_tool_result", custom_tool_use_id: e.id,
            content: [{ type: "text", text: "A" }] }));
        },
      }).catch((error: Error) => error);
      const history = (await service.listEvents(parallel.id, { limit: 1000 })).data;
      check("run: one callback for " + count + " parallel answers", !(reply instanceof Error) &&
        reply.output === "answered" && reply.interruptionsAnswered === 1 && calls.join() === String(count) &&
        history.filter(e => e.type === "user.custom_tool_result").length === count &&
        history.filter(e => e.type === "agent.tool_result").length === count);
    }

    const partial = await client.sessions.create({ agent: "questions", environment_id: "workspace" });
    faux.setResponses([questions(51)]);
    const cancelBatch = new AbortController();
    const send = client.sessions.events.send;
    const batches: number[] = [];
    client.sessions.events.send = async (...args) => {
      const accepted = await send(...args);
      if (args[1].events[0]?.type === "user.custom_tool_result") {
        batches.push(accepted.data.length);
        cancelBatch.abort(new Error("cancel after the first batch"));
      }
      return accepted;
    };
    try {
      const interrupted = await run(client, partial.id, "ask all", {
        timeoutMs: 5000, signal: cancelBatch.signal,
        onInterrupt: async ({ pending }) => pending.map(e => ({ type: "user.custom_tool_result",
          custom_tool_use_id: e.id, content: [{ type: "text", text: "A" }] })),
      }).catch((error: unknown) => error);
      const pending = (await sessionWork.pending(partial.id)).filter(e => e.event.type === "user.custom_tool_result");
      check("run: abort between batches preserves exactly the first delivery",
        interrupted === cancelBatch.signal.reason && batches.join() === "50" && pending.length === 50);
    } finally { client.sessions.events.send = send; }

    // ── a plain run resolves with the agent's answer ─────────────────────────────
    faux.setResponses([fauxAssistantMessage("the answer is 42", { stopReason: "stop" })]);
    const simple = await client.sessions.create({ agent: "default", environment_id: "workspace" });
    const result = await run(client, simple.id, "what is the answer?", { timeoutMs: 20_000 });
    check("run: resolves with the agent's output", result.output === "the answer is 42");
    check("run: collected the events it saw", result.events.some((e) => e.type === "session.status_idle"));
    check("run: nothing needed answering", result.interruptionsAnswered === 0);

    const ack = sessionWork.settleInputs.bind(sessionWork);
    const write = sessionWork.recordOutput.bind(sessionWork);
    const publish = broadcaster.publish.bind(broadcaster);
    for (const fault of ["slow input", "input write", "input receipt", "answer receipt", "idle receipt", "silent broadcast"]) {
      const s = await client.sessions.create({ agent: "default", environment_id: "workspace" });
      // The first quiet interval ends while the worker is still closing the session.
      if (fault === "silent broadcast") releaseDelay = 1100;
      let failures = 0;
      let calls = 0;
      const live: string[] = [];
      faux.setResponses([async () => {
        calls++;
        return fauxAssistantMessage("answer " + fault, { stopReason: "stop" });
      }]);
      sessionWork.settleInputs = async (...args) => {
        if (fault === "slow input") await delay(120);
        if (fault === "input write" && failures++ < 2) {
          await delay(40);
          throw new Error("failed input write");
        }
        await ack(...args);
        if (fault === "input receipt" && !failures++) throw new Error("lost input receipt");
      };
      sessionWork.recordOutput = async (...args) => {
        await write(...args);
        const target = fault === "answer receipt" ? "agent.message" : fault === "idle receipt" ? "session.status_idle" : undefined;
        if (args[1].some(e => e.type === target) && failures++ < 2) throw new Error("lost output receipt");
      };
      broadcaster.publish = (id, e) => {
        if (id === s.id) live.push(e.type);
        if (fault !== "silent broadcast") publish(id, e);
      };
      try {
        const answer = await run(client, s.id, "hello", { timeoutMs: 3500 });
        check("run: " + fault, answer.output === "answer " + fault && calls === 1);
        check("run: " + fault + " reconciles once", answer.events.filter(e => e.type === "agent.message").length === 1 &&
          answer.events.at(-1)?.type === "session.status_idle");
        check("run: " + fault + " waits for teardown", !(await sessionWork.peek(s.id)));
        if (fault === "slow input") check("run: the input echo precedes the answer", live.indexOf("user.message") < live.indexOf("agent.message"));
        const failuresExpected = fault === "input receipt" ? 1 : fault === "slow input" || fault === "silent broadcast" ? 0 : 2;
        check("run: " + fault + " reports only injected errors", errors.length === failuresExpected &&
          errors.every(error => error instanceof Error && /failed input write|lost .* receipt/.test(error.message)));
        errors.length = 0;
      } finally {
        releaseDelay = 0;
        sessionWork.settleInputs = ack;
        sessionWork.recordOutput = write;
        broadcaster.publish = publish;
      }
    }

    // Miss the failed input echo and idle while unrelated live traffic keeps arriving.
    const invalid = await client.sessions.create({ agent: "default", environment_id: "missing" });
    broadcaster.publish = () => {};
    const traffic = setInterval(() => publish(invalid.id, {
      type: "session.status_running", id: crypto.randomUUID(), processed_at: new Date().toISOString(),
    }), 30);
    try {
      const failure = await run(client, invalid.id, "cannot start", { timeoutMs: 1500 }).catch(error => error);
      check("run: a rejected input terminates despite missed broadcasts and unrelated live events",
        failure instanceof RunInputFailedError && failure.sessionId === invalid.id && errors.length === 1);
      errors.length = 0;
    } finally {
      clearInterval(traffic);
      broadcaster.publish = publish;
    }

    // Drop the original SSE connection and fail the first durable page read.
    // Neither recovery step may repeat the POST.
    const disconnected = await client.sessions.create({ agent: "default", environment_id: "workspace" });
    let streams = 0, reads = 0, posts = 0;
    const flaky = new ManagedAgentsClient({ baseUrl, fetch: async (url, init) => {
      const target = new URL(String(url));
      if (init?.method === "POST") posts++;
      if (target.pathname.endsWith("/events/stream") && streams++ === 0) return new Response("");
      if (target.searchParams.has("page") && reads++ === 0) return new Response("", { status: 503 });
      return fetch(url, init);
    } });
    faux.setResponses([fauxAssistantMessage("caught up", { stopReason: "stop" })]);
    const recovered = await run(flaky, disconnected.id, "once", { timeoutMs: 4000 });
    check("run: temporary history outage during reconnect", recovered.output === "caught up" &&
      streams >= 2 && reads >= 2 && posts === 1 && recovered.events.at(-1)?.type === "session.status_idle");

    // Reconnect while the final idle is already in history but release is slow.
    const closing = await client.sessions.create({ agent: "default", environment_id: "workspace" });
    streams = 0;
    releaseDelay = 750;
    faux.setResponses([fauxAssistantMessage("finished", { stopReason: "stop" })]);
    const closingReply = await run(flaky, closing.id, "close", { timeoutMs: 4000 });
    releaseDelay = 0;
    check("run: gap fill waits for teardown", streams >= 2 && closingReply.session.status === "idle" &&
      !await sessionWork.peek(closing.id) && closingReply.output === "finished");
    await client.sessions.delete(closing.id);

    // ── a pause is answered and the run continues ────────────────────────────────
    const file = join(work, "approved.txt");
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("Write", { path: file, content: "ok\n" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("wrote it", { stopReason: "stop" }),
    ]);
    const asked: string[] = [];
    const confirmed = await run(client, simple.id, "write the file", {
      timeoutMs: 20_000,
      onInterrupt: async ({ pending }) => pending.map((event) => {
        asked.push(event.type === "agent.tool_use" ? event.name : event.type);
        return { type: "user.tool_confirmation" as const, tool_use_id: event.id, result: "allow" as const };
      }),
    });
    check("run: requires_action is not an ending — it answers and continues", confirmed.interruptionsAnswered === 1 && confirmed.output === "wrote it");
    check("run: onInterrupt is handed the blocking tool use", asked.join() === "Write");
    let written = "";
    try { written = readFileSync(file, "utf8"); } catch { /* checked */ }
    check("run: the confirmed call ran", written === "ok\n");

    // Both runs report a session.error. Only the second one failed its turn.
    const retried = await client.sessions.create({ agent: "retry-once", environment_id: "workspace" });
    faux.setResponses([fauxAssistantMessage("recovered", { stopReason: "stop" })]);
    const success = await run(client, retried.id, "retry", { timeoutMs: 4000 });
    check("run: a transient worker error does not fail a later success", errors.length === 1 &&
      success.events.some(e => e.type === "session.error") && success.output === "recovered");
    errors.length = 0;

    const ask = (name: string) => fauxAssistantMessage([
      fauxText("starting"), fauxToolCall("Write", { path: join(work, name), content: "x" }),
    ], { stopReason: "toolUse" });
    const fail = async () => { throw new Error("model exploded after approval"); };
    const failed = await client.sessions.create({ agent: "default", environment_id: "workspace" });
    faux.setResponses([ask("before-failure"), fail, fail, fail, fail]);
    const failure = await run(client, failed.id, "start", {
      timeoutMs: 8500, onInterrupt: async ({ pending }) => pending.map(e => ({
        type: "user.tool_confirmation" as const, tool_use_id: e.id, result: "allow" as const,
      })),
    }).catch(error => error);
    check("run: failed execution never returns progress as a successful answer", failure instanceof RunExecutionError &&
      failure.sessionId === failed.id && !!failure.inputId && failure.error.type === "execution_error" &&
      failure.message.includes("model exploded"));

    const cancelled = await client.sessions.create({ agent: "default", environment_id: "workspace" });
    faux.setResponses([fauxAssistantMessage("partial", { stopReason: "aborted" })]);
    const stopped = await run(client, cancelled.id, "stop", { timeoutMs: 3000 }).catch(error => error);
    check("run: a cancelled turn is distinct from a discarded input",
      stopped instanceof RunCancelledError && stopped.phase === "execution" && stopped.sessionId === cancelled.id);

    for (const mode of ["abort", "timeout"]) {
      const paused = await client.sessions.create({ agent: "default", environment_id: "workspace" });
      faux.setResponses([ask(mode)]);
      let release!: () => void;
      const hold = new Promise<void>(resolve => { release = resolve; });
      const controller = new AbortController();
      const reason = new Error("cancel this client");
      let callbackSignal: AbortSignal | undefined;
      const waiting = run(client, paused.id, "ask", {
        signal: controller.signal, timeoutMs: mode === "timeout" ? 500 : 5000,
        onInterrupt: async ({ pending, signal }) => {
          callbackSignal = signal;
          if (mode === "abort") queueMicrotask(() => controller.abort(reason));
          await hold;
          return pending.map(e => ({ type: "user.tool_confirmation" as const, tool_use_id: e.id, result: "allow" as const }));
        },
      }).catch(error => error);
      const early = await Promise.race([waiting, delay(1600, undefined)]);
      check("run: " + mode + " stops waiting for a non-cooperative callback", callbackSignal?.aborted === true &&
        callbackSignal.reason === early &&
        (mode === "abort" ? early === reason : early instanceof RunTimeoutError));
      release();
      await waiting;
      const events = (await service.listEvents(paused.id)).data;
      const idle = events.at(-1);
      check("run: " + mode + " leaves the approval pending without a late reply",
        idle?.type === "session.status_idle" && idle.stop_reason.type === "requires_action" &&
        !events.some(e => e.type === "user.tool_confirmation" || e.type === "user.interrupt"));
    }

    // ── the same pause with no handler rejects rather than waits ────────────────
    faux.setResponses([fauxAssistantMessage(fauxToolCall("Write", { path: join(work, "never.txt"), content: "x" }), { stopReason: "toolUse" })]);
    let rejected: unknown;
    try {
      await run(client, simple.id, "write another", { timeoutMs: 20_000 });
    } catch (error) {
      rejected = error;
    }
    check("run: without onInterrupt a pause rejects immediately", rejected instanceof RunInterruptedError && rejected.pending[0]?.type === "agent.tool_use");
  } finally {
    await managed.close();
    await worker.stop();
    faux.unregister();
    rmSync(root, { recursive: true, force: true });
  }

  await someoneElsesIdle();

  const passed = checks.filter(([, ok]) => ok).length;
  console.log(`\n${passed}/${checks.length} checks passed`);
  if (passed !== checks.length) process.exit(1);
  console.log("✅ CLIENT RUN E2E PASS");
}

/**
 * The session was already busy when we sent: the turn it was on ends idle BEFORE our message is
 * processed. Scripted, because what is under test is run()'s reading of the order, not the
 * engine's ability to produce it.
 */
async function someoneElsesIdle(): Promise<void> {
  const order: string[] = [];
  const event = (body: Record<string, unknown>, id: string): ManagedEventResource => ({ ...body, id, processed_at: null }) as ManagedEventResource;
  const ours = { type: "user.message", content: [{ type: "text", text: "go" }], id: "mine", processed_at: null };
  const client = {
    sessions: {
      events: {
        stream: async () => {
          order.push("stream");
          return {
            [Symbol.asyncIterator]: async function* () {
              yield event({ type: "agent.message", content: [{ type: "text", text: "an old answer" }] }, "o1");
              yield event({ type: "session.status_idle", stop_reason: { type: "end_turn" } }, "o2");
              yield { ...ours, processed_at: new Date().toISOString() } as ManagedEventResource;
              yield event({ type: "session.status_running" }, "n1");
              yield event({ type: "agent.message", content: [{ type: "text", text: "our answer" }] }, "n2");
              yield event({ type: "session.status_idle", stop_reason: { type: "end_turn" } }, "n3");
            },
          };
        },
        send: async () => {
          order.push("send");
          return { data: [ours] };
        },
      },
      retrieve: async (id: string) => ({ id }),
    },
  } as unknown as ManagedAgentsClient;
  const result = await run(client, "s", "go");
  check("run: an idle from the turn already running is not ours", result.output === "our answer");
  check("run: opens the stream before sending", order.join() === "stream,send");
}

await main();
