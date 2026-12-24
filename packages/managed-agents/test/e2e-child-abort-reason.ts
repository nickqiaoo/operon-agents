/** A child stopped in the middle of a turn tells its parent why: its deadline, or a cancellation. */
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { Agent, createServerHarness } from "operon-agents";
import { MemorySessionRepository } from "operon-agents/advanced";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider, type FauxResponseStep } from "./faux.ts";
import { MemoryManagedSessionStore, MemorySessionWork, SessionService, SessionWorker } from "../src/server/index.ts";

const faux = registerFauxProvider();

/** Run a child whose model does not answer, let `stop` end it, and return what its task recorded. */
async function childResult(timeoutMs: number, background: boolean, stop?: (service: SessionService, rootId: string) => Promise<unknown>) {
  const work = new MemorySessionWork();
  const metadataStore = new MemoryManagedSessionStore();
  const repository = new MemorySessionRepository();
  const alice = new SessionService({ metadataStore, work }).asUser("alice");
  const harness = await createServerHarness({
    infrastructure: () => ({ sessionRepository: repository }), ...faux.harnessModel(),
  });
  const model = faux.harnessModel().config.defaults.model;
  const worker = new SessionWorker({
    harness, metadataStore, work, taskLimits: { timeoutMs }, claimIntervalMs: 10, inputPollIntervalMs: 15,
    environments: { resolve: () => ({ workDir: "/" }) },
    agents: { resolve: () => ({ bindings: { agent: new Agent({ name: "main", model, subagents: [new Agent({ name: "reviewer" })] }) } }) },
  });
  let started = false;
  const until = async (done: () => boolean | Promise<boolean>) => {
    for (const end = Date.now() + 10_000; !await done(); await sleep(10)) assert(Date.now() < end, "timed out waiting");
  };
  try {
    await worker.start();
    const session = await alice.create({ agent: "default", environment_id: "default" });
    // A background child and its parent ask the model in either order.
    const answer: FauxResponseStep = async (context, options) => {
      if (!JSON.stringify(context.messages).includes("review this")) {
        return fauxAssistantMessage(fauxToolCall("Agent", {
          name: "amy", subagent_type: "reviewer", prompt: "review this", description: "review", run_in_background: background,
        }), { stopReason: "toolUse" });
      }
      if (context.messages.some(message => message.role === "toolResult")) return fauxAssistantMessage("end", { stopReason: "stop" });
      // The child. A real provider drops the request when the turn is cancelled.
      started = true;
      await new Promise<void>(resolve => { options?.signal?.addEventListener("abort", () => resolve(), { once: true }); });
      return fauxAssistantMessage("late", { stopReason: "stop" });
    };
    faux.setResponses(Array.from({ length: 4 }, () => answer));
    await alice.sendEvents(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "go" }] }] });
    await until(() => started);
    if (stop) {
      await until(async () => (await alice.retrieve(session.id)).status === "idle");
      await stop(alice, session.id);
    }
    const task = async () => (await work.tasks.children(session.id))[0];
    await until(async () => (await task())?.result !== undefined);
    const { status, output } = (await task())!.result!;
    return { status, output };
  } finally {
    await worker.stop();
  }
}

try {
  assert.deepEqual(await childResult(1_500, false), { status: "aborted", output: "Deadline exceeded" });
  // Archiving the root cancels the children it left running.
  assert.deepEqual(await childResult(60_000, true, (service, id) => service.archive(id)), { status: "aborted", output: "Cancelled" });
  console.log("PASS a stopped child reports its deadline or its cancellation");
} finally { faux.unregister(); }
