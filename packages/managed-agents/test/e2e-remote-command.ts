import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { createServerHarness, type Environment } from "operon-agents";
import { bashTool, MemorySessionRepository, NullEnvironment, StoreBackgroundTaskPersistence } from "operon-agents/advanced";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "./faux.ts";
import { MemoryManagedSessionStore, MemorySessionWork, SessionService, SessionWorker } from "../src/server/index.ts";

const repository = new MemorySessionRepository();
const metadataStore = new MemoryManagedSessionStore();
const work = new MemorySessionWork();
const client = new SessionService({ work, metadataStore }).asUser("tenant");
const faux = registerFauxProvider();
let started = 0, disconnected = 0, finished = false, path = "";
const errors: unknown[] = [];
const environment = (): Environment => {
  const env: Environment = new NullEnvironment();
  Object.assign(env, { fileSystemId: "test-remote-sandbox" });
  Object.assign(env.commands, {
    durable: true,
    async start(_: string, options: { outputFile: string }) {
      started++;
      path = options.outputFile;
      return { pid: 87, async disconnect() { disconnected++; }, wait() { assert.fail("must release remote handle"); } };
    },
    async list() { return finished ? [] : [{ pid: 87, cmd: "job", args: [path] }]; },
  });
  Object.assign(env.files, {
    async write() {},
    async read(file: string) {
      if (finished && file === path + ".exit") return Buffer.from("0");
      throw Object.assign(new Error("pending"), { code: "ENOENT" });
    },
  });
  return env;
};

async function worker() {
  const harness = await createServerHarness({
    infrastructure: () => ({ sessionRepository: repository }), ...faux.harnessModel(),
    config: { defaults: { ...faux.harnessModel().config.defaults, permission: { mode: "yolo" } } },
  });
  return new SessionWorker({
    harness, work, metadataStore, concurrency: 1,
    agents: { resolve: () => ({ bindings: { tools: [bashTool] } }) },
    environments: { resolve: () => ({ workDir: "/", environment: environment() }) },
    inputPollIntervalMs: 15, claimIntervalMs: 10,
    onError(e) { errors.push(e); },
  });
}
const session = await client.create({ agent: "default", environment_id: "sandbox" });
async function wait(text: string) {
  for (let i = 0; i < 300; i++) {
    if (errors.length) throw errors[0];
    const history = await client.listEvents(session.id);
    if (!await work.peek(session.id) && history.data.some(e => e.type === "agent.message" && e.content[0]?.text === text)) return;
    await sleep(15);
  }
  assert.fail(JSON.stringify((await client.listEvents(session.id)).data.slice(-6)));
}
let current = await worker();
try {
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("Bash", { command: "fake job", run_in_background: true }), { stopReason: "toolUse" }),
    fauxAssistantMessage("submitted", { stopReason: "stop" }),
    fauxAssistantMessage("done", { stopReason: "stop" }),
  ]);
  current.start();
  await client.sendEvents(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "run" }] }] });
  await wait("submitted");
  assert.equal(started, 1);
  assert.equal(disconnected, 1);
  await current.stop();
  finished = true;
  await client.deliverExternal(session.id, { type: "external.wake", source: "sandbox", event_id: "87-done" });
  current = await worker();
  current.start();
  await wait("done");
  assert.equal(started, 1);
  const handle = await repository.open(session.id, { userId: "tenant" });
  assert(handle);
  const persistence = new StoreBackgroundTaskPersistence(handle.store);
  const history = await persistence.history(1);
  assert.equal(history.data[0]?.status, "completed");
  assert.equal((await persistence.listPending()).length, 0);
  await handle.store.close?.();
  console.log("Remote sandbox job released its worker and completed on a fresh worker");
} finally {
  await current.stop();
  faux.unregister();
}

