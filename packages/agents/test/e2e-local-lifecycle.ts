import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { buildSteerMessage, steerQueuedRecord, DiskSessionRepository, LocalEnvironment } from "operon-agents-core";
import { createHarness, createLocalHarness } from "../src/index.ts";
import { cronExtension, DEFAULT_CRON_JITTER_CONFIG, type CronHandle } from "../src/advanced.ts";
import { LocalInstructions, LocalSkills } from "../src/local-cache.ts";
import { mutableClock } from "../src/internal.ts";
import { localCronPersistence } from "../src/cron/persist.ts";
import { fauxAssistantMessage, registerFauxProvider } from "./faux.ts";

const root = await mkdtemp(join(tmpdir(), "harness-local-"));
// The default skill roots include the home directory: what this machine has installed is not part of the test.
process.env.HOME = process.env.USERPROFILE = join(root, "home");
const faux = registerFauxProvider();
const workDir = join(root, "work");
const base = { modelManager: faux.harnessModel().modelManager, config: { workDir, ...faux.harnessModel().config } };

async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 250; i++) {
    if (await check()) return;
    await sleep(10);
  }
  assert.fail("Condition timed out: " + check);
}

async function local() {
  const skill = join(workDir, ".agents", "skills", "example");
  await mkdir(skill, { recursive: true });
  const write = async (text: string) => {
    await writeFile(join(skill, "SKILL.md"), "---\nname: example\ndescription: " + text + "\n---\nUse example.");
    await writeFile(join(workDir, "AGENTS.md"), text);
  };
  await write("before");
  const cache = new LocalInstructions();
  let reads = 0;
  const read = () => cache.read(join(workDir, "AGENTS.md"), () => {
    reads++;
    return readFile(join(workDir, "AGENTS.md"), "utf8");
  });
  assert.deepEqual(await Promise.all([read(), read()]), ["before", "before"]);
  assert.equal(reads, 1);
  const skills = new LocalSkills();
  const snapshot = await skills.get(workDir, []);
  assert.equal(await skills.get(workDir, []), snapshot);
  const options = { ...base, homeDir: join(root, "local"), loadDiskProfiles: false };
  const harness = await createLocalHarness(options);
  try {
    const [a, b] = await Promise.all([harness.sessions.create(), harness.sessions.create()]);
    const description = (session: typeof a) => session.skills.listSkills().find(s => s.name === "example")?.description;
    const instructions = async (session: typeof a) => (await session.core.resolveSystemPromptContext(session.environment)).agentsMd?.split("\n").at(-1);
    assert.equal(description(a), "before");
    assert.equal(description(b), "before");
    assert.equal(await instructions(a), "before");
    assert.equal(await instructions(b), "before");
    await write("after");
    assert.equal(await read(), "after");
    assert.equal(reads, 2);
    assert.notEqual(await skills.get(workDir, []), snapshot);
    const c = await harness.sessions.create();
    assert.equal(description(c), "after");
    assert.equal(await instructions(c), "after");
    assert.equal(description(a), "before");
    assert.equal(await instructions(a), "before");
    assert.equal(harness.sessions.loaded.size, 3);
  } finally { await harness.close(); }

  let opens = 0;
  const releases: number[] = [];
  const idle = await createLocalHarness({
    ...options,
    sessionIdleTimeoutMs: 30,
    resolveBindings: ({ session }) => {
      if (session.title !== "rebuild") return;
      const open = ++opens;
      return { context: { open }, release: () => { releases.push(open); } };
    },
  });
  try {
    const session = await idle.sessions.create({ title: "rebuild" });
    assert.deepEqual(session.context, { open: 1 });
    const hold = session.holdAtBoundary();
    await sleep(100);
    assert.equal(idle.sessions.get(session.id), session);
    hold.release();
    // Visibility ends as soon as close starts. Wait for actual binding cleanup.
    await until(() => releases.length === 1);
    assert.equal(idle.sessions.loaded.size, 0);
    assert.ok(await idle.sessions.summary(session.id));
    assert.deepEqual(releases, [1]);
    const restored = await idle.sessions.resume(session.id);
    assert.notEqual(restored, session);
    assert.deepEqual(restored.context, { open: 2 });
    await until(() => releases.length === 2);
    assert.deepEqual(releases, [1, 2]);
    const direct = await idle.sessions.create({ bindings: { environment: new LocalEnvironment(workDir) } });
    const context = await idle.sessions.create({ bindings: { context: { project: "local" } } });
    await sleep(120);
    assert.equal(idle.sessions.get(direct.id), direct);
    assert.equal(idle.sessions.get(context.id), context);
    assert.deepEqual((await idle.sessions.resume(context.id)).context, { project: "local" });
    assert.equal(await direct.tryUnload(), true);
  } finally { await idle.close(); }

  const owner = await createLocalHarness(options);
  const first = await owner.sessions.create();
  const concurrent = await createLocalHarness(options);
  try {
    const job = first.extensionHandle<CronHandle>("cron")!.addTask({ cron: "0 3 * * *", prompt: "preserve me" });
    assert.equal((await concurrent.sessions.create()).extensionHandle("cron"), undefined);
    await concurrent.close();
    await first.close();
    assert.equal(JSON.parse(await readFile(join(options.homeDir, "cron.json"), "utf8"))[0].id, job.id);
  } finally {
    await concurrent.close();
    await owner.close();
  }
  const next = await createLocalHarness(options);
  try {
    const resumed = await next.sessions.resume(first.id);
    assert.equal(resumed.extensionHandle<CronHandle>("cron")!.listTasks()[0]?.prompt, "preserve me");
  } finally { await next.close(); }

  const path = join(options.homeDir, "cron.json");
  await writeFile(path, "invalid");
  const broken = await createLocalHarness(options);
  try {
    assert.equal((await broken.sessions.create()).extensionHandle("cron"), undefined);
    assert.equal(await readFile(path, "utf8"), "invalid");
  } finally { await broken.close(); }
}

/** Past a few dozen files the check is amortized over a burst of opens. It must still settle. */
async function largeCatalog() {
  const dir = join(root, "large");
  const write = (i: number, text: string) => writeFile(join(dir, ".agents", "skills", "s" + i, "SKILL.md"), "---\nname: s" + i + "\ndescription: " + text + "\n---\nx");
  for (let i = 0; i < 40; i++) {
    await mkdir(join(dir, ".agents", "skills", "s" + i), { recursive: true });
    await write(i, "before");
  }
  const skills = new LocalSkills();
  const first = await skills.get(dir, []);
  await write(7, "after");
  await until(async () => await skills.get(dir, []) !== first);
  assert.equal((await skills.get(dir, [])).listSkills().find(s => s.name === "s7")?.description, "after");
}

async function scheduled() {
  const persistence = localCronPersistence(join(root, "jobs.json"));
  const clock = mutableClock(new Date(2026, 4, 1, 12).getTime());
  let attempts = 0;
  const start = () => createHarness({
    ...base,
    infrastructure: () => ({ sessionRepository: new DiskSessionRepository(join(root, "schedule")) }),
    extensions: [cronExtension({ clocks: clock, persistence, pollIntervalMs: null,
      jitter: { ...DEFAULT_CRON_JITTER_CONFIG, noJitter: true } })],
    resolveBindings(request) {
      if (request.operation === "restore" && ++attempts === 1) throw new Error("Temporarily offline");
    },
  });
  const first = start();
  let id: string;
  try {
    const session = await first.sessions.create();
    id = session.id;
    const handle = session.extensionHandle<CronHandle>("cron")!;
    const job = handle.addTask({ cron: "* * * * *", prompt: "do this once", recurring: false });
    const fork = await first.sessions.fork(id);
    const other = fork.extensionHandle<CronHandle>("cron")!;
    assert.deepEqual(other.listTasks(), []);
    assert.equal(other.removeTask(job.id), false);
    assert.equal(await session.tryUnload(), true);
    assert.throws(() => handle.removeTask(job.id), /detached/);
    assert.equal((await persistence.load())[0]?.sessionId, id);
  } finally { await first.close(); }

  const second = start();
  try {
    await second.ready();
    const scheduler = second.services.handle<{ tick(): void }>("cron");
    clock.set(clock.wallNow() + 61_000);
    scheduler.tick();
    await until(() => attempts === 1);
    await sleep(25);
    assert.equal(second.sessions.loaded.size, 0);
    assert.equal((await persistence.load()).length, 1);
    faux.setResponses([fauxAssistantMessage("delivered", { stopReason: "stop" })]);
    scheduler.tick();
    scheduler.tick();
    await until(async () => (await persistence.load()).length === 0);
    await until(async () => JSON.stringify(await second.sessions.messages(id)).includes("delivered"));
    assert.equal(attempts, 2);
    const live = second.sessions.get(id)!;
    live.extensionHandle<CronHandle>("cron")!.addTask({ cron: "* * * * *", prompt: "cancel me" });
    const peer = await second.sessions.create();
    peer.extensionHandle<CronHandle>("cron")!.addTask({ cron: "* * * * *", prompt: "independent", recurring: false });
    faux.setResponses([fauxAssistantMessage("other job handled", { stopReason: "stop" })]);
    const hold = live.holdAtBoundary();
    clock.set(clock.wallNow() + 60_000);
    scheduler.tick();
    await until(async () => JSON.stringify(await second.sessions.messages(peer.id)).includes("other job handled"));
    await until(async () => (await persistence.load()).length === 1);
    const pending = (await persistence.load())[0]!;
    assert.equal(pending.sessionId, live.id);
    assert.equal(pending.lastFiredAt, undefined);
    assert.equal(live.status.hasQueuedMessages, false);
    hold.release();
    await second.sessions.close(id);
    await second.sessions.delete(id);
    assert.deepEqual(await persistence.load(), []);
  } finally { await second.close(); }
}

// Seed the exact durable records that survive a crash at each boundary. Reopening
// must consume a queued delivery once, even if the registry missed its final save.
async function recoverCronDelivery() {
  const persistence = localCronPersistence(join(root, "crash-jobs.json"));
  const clock = mutableClock(new Date(2026, 4, 1, 12).getTime());
  const start = () => createHarness({
    ...base, infrastructure: () => ({ sessionRepository: new DiskSessionRepository(join(root, "crash")) }),
    extensions: [cronExtension({ persistence, clocks: clock, pollIntervalMs: null,
      jitter: { ...DEFAULT_CRON_JITTER_CONFIG, noJitter: true } })],
  });
  const first = start();
  const session = await first.sessions.create();
  const id = session.id;
  const task = session.extensionHandle<CronHandle>("cron")!.addTask({ cron: "* * * * *", prompt: "recover", recurring: false });
  const pending = { id: "cron_test", through: clock.wallNow() + 60_000, stale: false };
  const queued = buildSteerMessage(task.prompt, {
    kind: "extension", extensionId: "cron", channel: "steering", metadata: { jobId: task.id },
  }, { id: pending.id });
  await session.core.store!.appendRecord(steerQueuedRecord(queued));
  await first.close();
  clock.set(clock.wallNow() + 61_000);
  faux.setResponses([fauxAssistantMessage("recovered", { stopReason: "stop" })]);
  for (let pass = 0; pass < 2; pass++) {
    await persistence.save([{ ...task, pending }]);
    const harness = start();
    try {
      await harness.ready();
      harness.services.handle<{ tick(): void }>("cron").tick();
      await until(async () => (await persistence.load()).length === 0);
      await until(async () => JSON.stringify(await harness.sessions.messages(id)).includes("recovered"));
      const page = await harness.sessions.messages(id);
      assert.equal(page.items.filter(i => i.kind === "message" && i.origin?.kind === "extension" && i.origin.steerId === pending.id).length, 1);
      const live = harness.sessions.get(id)!;
      const log = await live.core.store!.readRecordPage({ limit: 100, order: "desc" });
      assert.equal(log.data.filter(r => r.record.type === "event.lifecycle" && r.record.event.type === "steer.queued").length, 1);
    } finally { await harness.close(); }
  }
}

async function migrateLegacyJobs() {
  const persistence = localCronPersistence(join(root, "legacy.json"));
  const harness = createHarness({
    ...base,
    extensions: [cronExtension({ persistence, pollIntervalMs: null })],
  });
  try {
    const source = await harness.sessions.create();
    const job = { id: "abcde123", cron: "* * * * *", prompt: "legacy", createdAt: Date.now() };
    await source.core.store!.putState("extension:cron:registry", [job]);
    await source.close();
    const fork = await harness.sessions.fork(source.id);
    assert.deepEqual(fork.extensionHandle<CronHandle>("cron")!.listTasks(), []);
    const original = await harness.sessions.resume(source.id);
    assert.deepEqual(original.extensionHandle<CronHandle>("cron")!.listTasks(), [{ ...job, sessionId: source.id }]);
    assert.deepEqual(await persistence.load(), [{ ...job, sessionId: source.id }]);
    assert.equal(await original.core.store!.getState("extension:cron:registry"), null);
    assert.equal(await fork.core.store!.getState("extension:cron:registry"), null);
  } finally { await harness.close(); }
}

try {
  await local();
  await largeCatalog();
  await migrateLegacyJobs();
  await scheduled();
  await recoverCronDelivery();
  console.log("PASS local cache refresh, safe idle unload, scheduled cold start, retry and deletion");
} finally {
  faux.unregister();
  await rm(root, { recursive: true, force: true });
}
