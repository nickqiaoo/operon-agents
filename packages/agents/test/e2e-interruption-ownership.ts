import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  askUserQuestionTool, defineAgent, DiskSessionRepository, getInterruptionState, INTERRUPTION_STATE_KEY,
  Runner, SessionInterruptedError, SessionNotInterruptedError, type SessionHandle,
} from "operon-agents-core";
import { createLocalHarness } from "../src/index.ts";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "./faux.ts";

const home = mkdtempSync(join(tmpdir(), "operon-local-pause-"));
const repo = new DiskSessionRepository(home);
let reads = 0;
let failRead = false;
let failWrite: "after-put" | "before-delete" | "after-delete" | undefined;
function observe({ store }: SessionHandle) {
  const get = store.getState.bind(store);
  const put = store.putState.bind(store);
  const remove = store.deleteState.bind(store);
  store.getState = key => {
    if (key === INTERRUPTION_STATE_KEY) {
      reads++;
      if (failRead) throw new Error("store offline");
    }
    return get(key);
  };
  store.putState = async (key, value) => {
    await put(key, value);
    if (key === INTERRUPTION_STATE_KEY && failWrite === "after-put") {
      failWrite = undefined;
      throw new Error("lost put response");
    }
  };
  store.deleteState = async key => {
    if (key === INTERRUPTION_STATE_KEY && failWrite === "before-delete") throw new Error("delete refused");
    await remove(key);
    if (key === INTERRUPTION_STATE_KEY && failWrite === "after-delete") throw new Error("lost delete response");
  };
}
const create = repo.create.bind(repo);
repo.create = async input => {
  const handle = await create(input);
  observe(handle);
  return handle;
};
const open = repo.open.bind(repo);
repo.open = async (...args) => {
  const handle = await open(...args);
  if (handle) observe(handle);
  return handle;
};

const faux = registerFauxProvider();
const bindings = { agent: defineAgent({ name: "picker", model: faux.getChatModel()!, tools: [askUserQuestionTool] }) };
const ask = () => fauxAssistantMessage(fauxToolCall("AskUserQuestion", {
  questions: [{ question: "Pick one", options: [{ label: "A" }, { label: "B" }] }],
}), { stopReason: "toolUse" });
const done = () => fauxAssistantMessage("done", { stopReason: "stop" });
const harness = await createLocalHarness({
  ...faux.harnessModel(), homeDir: home, loadDiskProfiles: false,
  infrastructure: () => ({ sessionRepository: repo }),
  config: { ...faux.harnessModel().config, workDir: home },
});
try {
  faux.setResponses([done(), ask(), done(), done(), ask(), done(), ask(), done(), ask()]);
  const fresh = await harness.sessions.create({ bindings });
  assert.equal((await fresh.prompt("hello")).status, "completed");
  const pausing = fresh.prompt("ask");
  const queued = assert.rejects(fresh.prompt("queued behind ask"), SessionInterruptedError);
  const result = await pausing;
  await queued;
  assert.equal(result.status, "interrupted");
  const id = result.interruptions[0]!.approvalId;
  // Neither the result nor a nested object returned by a listing owns the continuation.
  Object.assign(getInterruptionState(result)!, { frames: {} });
  const [pending] = await fresh.pendingInterruptions();
  assert.equal(pending?.approvalId, id);
  Object.assign(pending.agent, { key: "tampered" });
  assert.equal((await fresh.pendingInterruptions())[0]?.agent.key, "picker");
  assert.equal(reads, 0, "new session, warm prompts, pause and repeated listings");
  await fresh.close();

  const restored = await harness.sessions.resume(fresh.id, { bindings });
  assert.equal(restored.status.state, "interrupted");
  assert.equal((await restored.pendingInterruptions())[0]?.approvalId, id);
  await assert.rejects(restored.respond({ unknown: { kind: "input", data: "A" } }), /not pending/);
  assert.equal((await restored.respond({ [id]: { kind: "input", data: "A" } })).status, "completed");
  await assert.rejects(restored.respond({}), SessionNotInterruptedError);
  assert.equal((await restored.prompt("again")).status, "completed");
  assert.equal((await restored.prompt("ask again")).status, "interrupted");
  await restored.cancelInterruption();
  assert.equal(restored.status.state, "idle");
  assert.deepEqual(await restored.pendingInterruptions(), []);
  assert.equal((await restored.prompt("after cancel")).status, "completed");
  assert.equal(reads, 1, "one read across reopen, resume, another pause, cancellation and warm prompts");

  failWrite = "after-put";
  await assert.rejects(restored.prompt("ask with uncertain write"), /lost put response/);
  assert.equal(restored.status.state, "interrupted");
  await assert.rejects(restored.prompt("must not run"), SessionInterruptedError);
  assert.equal((await restored.pendingInterruptions()).length, 1);
  assert.equal(reads, 2, "a lost acknowledgement requires one reconciliation");
  failWrite = "before-delete";
  await assert.rejects(restored.cancelInterruption(), /delete refused/);
  assert.equal(restored.status.state, "interrupted");
  assert.equal(reads, 3);
  failWrite = "after-delete";
  await assert.rejects(restored.cancelInterruption(), /lost delete response/);
  assert.equal(restored.status.state, "idle");
  assert.deepEqual(await restored.pendingInterruptions(), []);
  failWrite = undefined;
  assert.equal((await restored.prompt("after committed delete")).status, "completed");
  assert.equal(reads, 4, "a committed delete cannot strand the live session");

  failWrite = "after-put";
  failRead = true;
  await assert.rejects(restored.prompt("lost put and offline store"), /lost put response/);
  assert.equal(restored.status.state, "interrupted", "do not wake queued work with an unknown outcome");
  assert.throws(() => restored.steer("cannot bypass a pause"), SessionInterruptedError);
  assert.equal(reads, 5);
  failRead = false;
  failWrite = undefined;
  await assert.rejects(restored.prompt("verify before running"), SessionInterruptedError);
  const [last] = await restored.pendingInterruptions();
  assert(last);
  assert.equal(reads, 6, "the first successful recheck restores the authoritative state");

  const prior = await restored.core.currentInterruption();
  assert(prior);
  failWrite = "after-put";
  const answers = { [last.approvalId]: { kind: "input" as const, data: "A" } };
  await assert.rejects(restored.respond(answers), /lost put response/);
  const recovery = await restored.core.currentInterruption();
  assert.equal(recovery?.phase, "recovery_required");
  assert.equal(recovery.revision, prior.revision + 2, "the resume and its failure each advance the revision");
  await assert.rejects(new Runner().resume(bindings.agent, { interruption: prior, answers },
    { session: restored.core }), /stale interruption state/);
  assert.equal(reads, 7, "stale answers are rejected under the lock without a storage lookup");
  await restored.cancelInterruption();
  assert.equal(reads, 7);
  console.log("PASS local interruption ownership, queued prompts, detached results and uncertain writes");
} finally {
  await harness.close();
  faux.unregister();
  rmSync(home, { recursive: true, force: true });
}
