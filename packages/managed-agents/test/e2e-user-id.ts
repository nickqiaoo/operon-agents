import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DiskManagedSessionStore,
  MemorySessionWork,
  ManagedSessionNotFoundError,
  SessionService,
} from "../src/server/index.ts";

const checks: Array<[string, boolean]> = [];
function check(label: string, ok: boolean): void {
  checks.push([label, ok]);
  console.log(ok ? `✅ ${label}` : `❌ ${label}`);
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "managed-user-id-"));
  try {
    // Deliberately ONE metadata store and ONE work table across both tenants: nothing but
    // userId separates them, so a passing isolation check can only be userId doing the work.
    // (A real deployment may also give each tenant its own store, which adds a second layer.)
    const metadataStore = new DiskManagedSessionStore(join(root, "managed"));
    const work = new MemorySessionWork();
    const service = new SessionService({ work, metadataStore });

    const alice = service.asUser("alice");
    const bob = service.asUser("bob");

    const a1 = await alice.create({ agent: "default", environment_id: "workspace", title: "alice one" });
    const a2 = await alice.create({ agent: "default", environment_id: "workspace", title: "alice two" });
    const b1 = await bob.create({ agent: "default", environment_id: "workspace", title: "bob one" });

    const aliceIds = (await alice.list()).data.map((s) => s.id).sort();
    const bobIds = (await bob.list()).data.map((s) => s.id).sort();

    check("alice sees exactly her own sessions", aliceIds.join("|") === [a1.id, a2.id].sort().join("|"));
    check("bob sees exactly his own session", bobIds.join("|") === [b1.id].join("|"));
    check("neither listing leaks into the other", !aliceIds.includes(b1.id) && !bobIds.includes(a1.id));

    // The shared store really does hold all three — the filtering above is doing the work,
    // not a coincidence of separate storage.
    const stored = (await metadataStore.list({ limit: 10, order: "desc" })).data;
    check("the shared store holds every tenant's session", stored.length === 3);
    check("each record carries the user ID the service stamped", stored.find((m) => m.sessionId === b1.id)?.userId === "bob");

    const unassigned = await service.create({ agent: "default", environment_id: "workspace" });
    const reopened = new DiskManagedSessionStore(join(root, "managed"));
    assert(await reopened.get(unassigned.id));
    const scoped = new SessionService({ metadataStore: reopened, work }).asUser("alice");
    await assert.rejects(scoped.retrieve(unassigned.id), ManagedSessionNotFoundError);
    await assert.rejects(scoped.update(unassigned.id, { title: "hidden" }), ManagedSessionNotFoundError);
    check("disk sessions without a userId are hidden from scoped lists",
      !(await scoped.list()).data.some(s => s.id === unassigned.id));

    for (const attempt of [
      () => alice.retrieve(b1.id), () => alice.update(b1.id, { title: "foreign" }),
      () => alice.archive(b1.id), () => alice.delete(b1.id),
      () => alice.listEvents(b1.id), () => alice.stream(b1.id, new AbortController().signal),
      () => alice.sendEvents(b1.id, { events: [{ type: "user.message", content: [{ type: "text", text: "hello" }] }] }),
    ]) await assert.rejects(async () => await attempt(), ManagedSessionNotFoundError);
    assert.equal((await bob.retrieve(b1.id)).title, "bob one");

    await alice.delete(a2.id);
    check("delete drops the session from its tenant's listing", !(await alice.list()).data.some((s) => s.id === a2.id));
    check("delete leaves the other tenant untouched", (await bob.list()).data.length === 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const failed = checks.filter(([, passed]) => !passed);
  console.log(`\n${String(checks.length - failed.length)}/${String(checks.length)} checks passed`);
  if (failed.length > 0) {
    console.log("❌ FAILED:", failed.map(([label]) => label).join(", "));
    process.exit(1);
  }
  console.log("✅ E2E PASS — managed host userId partitioning");
}

await main();
