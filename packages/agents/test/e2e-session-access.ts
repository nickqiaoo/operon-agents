import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiskSessionRepository, MemorySessionRepository, NullEnvironment } from "operon-agents-core";
import { createServerHarness, SessionRepositoryNotFoundError, SessionDependencyMissingError } from "../src/index.ts";
import { registerFauxProvider, fauxAssistantMessage, offeredToolNames } from "./faux.ts";

const root = await mkdtemp(join(tmpdir(), "session-access-"));
const faux = registerFauxProvider();
try {
  const records = new MemorySessionRepository();
  await records.create({ id: "missing-user-id", workDir: "/" });
  const plain = await createServerHarness({
    ...faux.harnessModel(),
    config: { ...faux.harnessModel().config, policy: { requireUserId: false } },
    infrastructure: () => ({ sessionRepository: records }),
  });
  try {
    assert.equal("createSession" in plain, false);
    assert.equal("has" in plain.sessions, false);
    assert.equal(Symbol.iterator in plain.sessions, false);
    await assert.rejects(plain.sessions.create(), /userId/);
    await assert.rejects(plain.sessions.create({ userId: "  " }), /userId/);
    await assert.rejects(plain.sessions.resume("missing-user-id"), /userId/);
    await assert.rejects(plain.sessions.fork("missing-user-id"), /userId/);
    assert.equal((await plain.sessions.list()).length, 1);
    const alice = plain.sessions.asUser("alice");
    const visible: boolean[] = [];
    const original = await alice.create({ bindings: { release() {
      for (const sessions of [plain.sessions, alice]) {
        visible.push(!!sessions.get(original.id), sessions.loaded.has(original.id));
      }
    } } });
    assert.equal(plain.sessions.loaded.get(original.id), original);
    await alice.close(original.id);
    assert.deepEqual(visible, [false, false, false, false]);
    assert.equal((await plain.sessions.resume(original.id)).userId, "alice");
    assert.equal((await plain.sessions.fork(original.id)).userId, "alice");
  } finally { await plain.close(); }

  // A slow user must not leave another user's handle runnable during host shutdown.
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const closed: string[] = [];
  const shuttingDown = await createServerHarness({
    ...faux.harnessModel(),
    infrastructure: () => ({ sessionRepository: records, close() { closed.push("infrastructure"); } }),
  });
  await shuttingDown.sessions.asUser("alice").create({ bindings: { async release() {
    entered.resolve();
    await release.promise;
    closed.push("alice");
  } } });
  const other = await shuttingDown.sessions.asUser("bob").create({ bindings: { release() { closed.push("bob"); } } });
  let modelCalls = 0;
  faux.setResponses([async () => { modelCalls++; return fauxAssistantMessage("unexpected"); }]);
  const shutdown = shuttingDown.close();
  try {
    await entered.promise;
    await assert.rejects(other.prompt("late message"), { name: "SessionClosedError" });
    assert.equal(modelCalls, 0);
    assert.equal(shuttingDown.sessions.loaded.size, 0);
    assert.ok(!closed.includes("infrastructure"));
  } finally { release.resolve(); await shutdown; }
  assert.deepEqual(closed.slice(0, 2).sort(), ["alice", "bob"]);
  assert.equal(closed.at(-1), "infrastructure");

  for (const repository of [new MemorySessionRepository(), new DiskSessionRepository(root)]) {
    let opening!: () => void;
    let finish!: () => void;
    const ready = new Promise<void>(resolve => { opening = resolve; });
    const wait = new Promise<void>(resolve => { finish = resolve; });
    const seen: string[] = [];
    const resolved: string[] = [];
    const harness = await createServerHarness({
      ...faux.harnessModel(),
      infrastructure: () => ({ sessionRepository: repository }),
      extensions: [{ id: "business", session(api) {
        api.on("session.start", ctx => { seen.push(ctx.userId!); });
      } }],
      resolveBindings: async request => {
        resolved.push(request.session.userId);
        if (request.session.title === "slow") { opening(); await wait; }
        return { context: request.session.userId };
      },
    });
    try {
      assert.equal(harness.policy.strictIsolation, true);
      assert.equal(harness.config.eventPublication, "committed");
      assert.throws(() => harness.sessions.asUser(" "));
      await assert.rejects(harness.sessions.create(), /userId/);
      const a = harness.sessions.asUser("alice");
      const b = harness.sessions.asUser("bob");
      const created = a.create({ id: "owned", title: "slow" });
      await ready;
      const wrong = assert.rejects(b.resume("owned"), SessionRepositoryNotFoundError);
      const wrongClose = assert.rejects(b.close("owned"), SessionRepositoryNotFoundError);
      const same = a.resume("owned");
      await Promise.all([wrong, wrongClose]);
      finish();
      const session = await created;
      assert.equal(await same, session);
      assert.equal(session.context, "alice");
      assert.equal(session.userId, "alice");
      assert.deepEqual(seen, ["alice"]);
      assert.deepEqual(resolved, ["alice"]);
      assert.ok(session.environment instanceof NullEnvironment);
      assert.equal(session.extensionHandle("cron"), undefined);
      assert.equal(a.loaded.get("owned"), session);
      assert.equal(b.loaded.size, 0);
      assert.equal(b.get("owned"), undefined);
      assert.equal(await b.summary("owned"), undefined);
      assert.equal((await b.list()).length, 0);
      assert.equal((await a.list()).length, 1);
      const opened: string[] = [];
      const unsubscribe = b.onOpened(session => { opened.push(session.id); });
      const [alice, bob] = await Promise.all([a.create(), b.create()]);
      unsubscribe();
      assert.deepEqual(opened, [bob.id]);
      assert.equal(alice.context, "alice");
      assert.equal(bob.context, "bob");
      assert.equal(a.get(bob.id), undefined);
      assert.equal(b.get(alice.id), undefined);
      await Promise.all([alice.close(), bob.close()]);
      assert.equal(await repository.open("owned", { userId: "bob" }), undefined);
      assert.equal(await repository.get("owned", { userId: "bob" }), undefined);
      await repository.delete("owned", { userId: "bob", purge: true });
      await repository.rename("owned", "changed", { userId: "bob" });
      assert.equal((await a.summary("owned"))?.title, "slow");
      const checkForeign = async () => {
        const before = resolved.length;
        for (const attempt of [
          () => b.resume("owned"), () => b.messages("owned"), () => b.fork("owned"),
          () => b.rename("owned", "wrong"), () => b.delete("owned"), () => b.restore("owned"),
        ]) await assert.rejects(async () => await attempt(), SessionRepositoryNotFoundError);
        assert.equal(resolved.length, before);
      };
      await checkForeign();
      assert.equal(a.get("owned"), session);
      faux.setResponses([(context) => {
        assert.ok(!offeredToolNames(context).includes("Bash"));
        return fauxAssistantMessage("done", { stopReason: "stop" });
      }]);
      const run = session.prompt("hello");
      assert.equal(await session.tryUnload(), false);
      assert.equal((await run).output, "done");
      const locked = session.core.withRunLock(async () => {
        assert.equal(await session.tryUnload(), false);
      });
      assert.equal(await session.tryUnload(), false);
      await locked;
      const held = session.holdAtBoundary();
      assert.equal(await session.tryUnload(), false);
      held.release();
      assert.equal(await session.tryUnload(), true);
      await checkForeign();
      await a.messages("owned");
      assert.equal(harness.sessions.loaded.size, 0);
      const denied = assert.rejects(b.resume("owned"), SessionRepositoryNotFoundError);
      const restored = await a.resume("owned");
      await denied;
      assert.notEqual(restored, session);
      assert.equal((await a.fork("owned")).userId, "alice");
      await a.delete("owned");
      await assert.rejects(b.restore("owned"), SessionRepositoryNotFoundError);
      await assert.rejects(a.resume("owned"), SessionRepositoryNotFoundError);
      await a.restore("owned");
      assert.equal((await a.resume("owned")).id, "owned");
      const explicit = await a.create({ bindings: { environment: new NullEnvironment() } });
      await explicit.close();
      const missing = a.resume(explicit.id);
      await Promise.all([
        assert.rejects(missing, SessionDependencyMissingError),
        assert.rejects(a.resume(explicit.id), SessionDependencyMissingError),
        assert.rejects(b.resume(explicit.id), SessionRepositoryNotFoundError),
      ]);
      await assert.rejects(a.create({ config: { mcp: { servers: {
        stdio: { transport: "stdio", command: "never" },
      } } } }), /stdio/);
    } finally {
      finish();
      await harness.close();
    }
  }
  console.log("PASS user access checks during construction, live use, durable reads, restore and fork");
} finally {
  faux.unregister();
  await rm(root, { recursive: true, force: true });
}
