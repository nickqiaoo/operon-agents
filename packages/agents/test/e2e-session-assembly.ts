import assert from "node:assert/strict";
import { MemorySessionRepository, type SessionStore, type SessionHandle } from "operon-agents-core";
import { createServerHarness, SessionClosedError } from "../src/index.ts";
import { registerFauxProvider, fauxAssistantMessage } from "./faux.ts";

const faux = registerFauxProvider({ provider: "faux", models: [{ id: "main" }, { id: "other" }] });
const repository = new MemorySessionRepository();
const open = repository.open.bind(repository);
const calls: string[] = [];
let failCommit = false;
let legacy = false;
repository.open = async (...args): Promise<SessionHandle | undefined> => {
  const handle = await open(...args);
  if (!handle) return;
  return { ...handle, store: new Proxy(handle.store, {
    get(target, key) {
      if (legacy && key === "putSessionSettings") return undefined;
      const value = target[key as keyof SessionStore];
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push(String(key) + ":" + (typeof args[0] === "string" ? args[0] : ""));
        if (failCommit && (key === "putSessionSettings" || (key === "putState" && args[0] === "session:permission"))) {
          throw new Error("write rejected");
        }
        return Reflect.apply(value, target, args);
      };
    },
  }) };
};
const defaults = { ...faux.harnessModel().config.defaults, disabledTools: ["TaskList"],
  extensions: { example: { team: "default" } },
  permission: { rules: [{ decision: "ask", scope: "user", pattern: "Update" } as const] } };
let lists = 0;
const harness = await createServerHarness({
  localTasks: { maxRunningTasks: 2 },
  ...faux.harnessModel(),
  config: { defaults, policy: { permission: { allowedModes: ["manual", "yolo", "workspace"] } } },
  infrastructure: () => ({ sessionRepository: repository }),
  resolveBindings: () => ({ subagentProvider: { list: () => { lists++; return []; }, get: () => undefined } }),
});
try {
  const a = harness.sessions.asUser("a");
  const b = harness.sessions.asUser("b");
  const first = await a.create({ config: { model: "faux/main", thinking: "medium", permission: { mode: "manual" }, limits: { maxTurns: 3 } } });
  const other = await b.create();
  const id = first.id;
  assert.equal(await a.resume(id, {}), first);
  await assert.rejects(a.resume(id, { config: {} } as never), /replaceConfig/);
  assert.ok(Object.isFrozen(harness.policy.permission!.allowedModes));
  assert.ok(Object.isFrozen(first.config.permission!.rules![0]));
  assert.equal(Reflect.set(first.config.disabledTools!, 0, "Other"), false);
  assert.equal(Reflect.set(first.config.extensions!.example as object, "team", "a"), false);
  defaults.extensions.example.team = "caller";
  assert.deepEqual(other.config.extensions!.example, { team: "default" });
  assert.deepEqual(harness.defaults.disabledTools, ["TaskList"]);
  await first.close();

  const replaceConfig = { model: "faux/other", thinking: "high", permission: { mode: "yolo" }, limits: { maxTurns: 8 } } as const;
  const off = a.onOpened(async session => {
    assert.equal(session.permissionMode, "yolo");
    session.setThinking("low");
    await session.setPermissionMode("workspace");
    throw new Error("adapter failed");
  });
  await assert.rejects(a.resume(id, { replaceConfig }), /adapter failed/);
  off();
  const cancel = a.onOpened(() => { void a.close(id); });
  await assert.rejects(a.resume(id, { replaceConfig }), SessionClosedError);
  cancel();
  for (legacy of [false, true]) {
    failCommit = true;
    await assert.rejects(a.resume(id, { replaceConfig }), /write rejected/);
    failCommit = false;
    calls.length = 0;
    const restored = await a.resume(id);
    assert.equal(restored.permissionMode, "manual");
    assert.equal(restored.modelSetting, "faux/main");
    assert.equal(restored.thinkingSetting, "medium");
    assert.equal(restored.config.limits?.maxTurns, 3);
    for (const key of ["session:model", "session:thinking", "session:permission", "interrupt"]) {
      assert.equal(calls.filter(call => call === "getState:" + key).length, 1, key);
    }
    assert.deepEqual(calls.filter(call => /^(put|append|delete)/.test(call)), []);
    await restored.close();
  }
  legacy = false;
  calls.length = 0;
  const changed = await a.resume(id, { replaceConfig });
  assert.equal(calls.filter(call => call === "putSessionSettings:").length, 1);
  await changed.close();
  const final = await a.resume(id);
  assert.equal(final.permissionMode, "yolo");
  assert.equal(final.modelSetting, "faux/other");
  assert.equal(final.config.limits?.maxTurns, 8);
  faux.setResponses([fauxAssistantMessage("ok", { stopReason: "stop" })]);
  lists = 0;
  assert.equal((await final.prompt("hello")).status, "completed");
  assert.equal(lists, 1);
} finally {
  await harness.close();
  faux.unregister();
}
console.log("PASS isolated snapshots, staged restore, cancellation, rollback, one tool listing per step");
