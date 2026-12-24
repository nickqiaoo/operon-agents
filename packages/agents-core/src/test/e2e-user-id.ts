/**
 * A user filter applies to both listings and point lookups. A trusted host can omit it
 * to access all sessions, including those created before user IDs were recorded.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DiskSessionRepository,
  MemorySessionRepository,
  type SessionRepository,
} from "../store/index.ts";

const checks: Array<[string, boolean]> = [];
function check(label: string, ok: boolean): void {
  checks.push([label, ok]);
  console.log(ok ? `✅ ${label}` : `❌ ${label}`);
}

const ids = (rows: readonly { readonly id: string }[]): string[] => rows.map((r) => r.id).sort();
const same = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().join("|") === [...b].sort().join("|");

async function suite(name: string, make: () => SessionRepository, workDirA: string, workDirB: string): Promise<void> {
  const repo = make();

  const alice1 = await repo.create({ workDir: workDirA, userId: "alice", title: "a1" });
  const alice2 = await repo.create({ workDir: workDirB, userId: "alice", title: "a2" });
  const bob1 = await repo.create({ workDir: workDirA, userId: "bob", title: "b1" });
  const legacy = await repo.create({ workDir: workDirA, title: "no user" });

  // Stamped and read back.
  check(`${name}: get() returns the userId it was created with`, (await repo.get(alice1.id))?.userId === "alice");
  check(`${name}: a session created without one has no userId`, (await repo.get(legacy.id))?.userId === undefined);

  // Filtered listing.
  const alices = await repo.list({ userId: "alice" });
  check(`${name}: list({userId}) returns only that user's sessions`, same(ids(alices), [alice1.id, alice2.id]));
  check(`${name}: list({userId}) excludes sessions without a user ID`, !ids(alices).includes(legacy.id));
  check(`${name}: list({userId}) carries the ID through`, alices.every((s) => s.userId === "alice"));
  check(`${name}: scoped lookups reject sessions without a user ID`,
    !(await repo.get(legacy.id, { userId: "alice" })) && !(await repo.open(legacy.id, { userId: "alice" })));

  // Unfiltered listing is unchanged — partitioning is opt-in at read time.
  const all = await repo.list();
  check(`${name}: list() with no filter still returns every session`, same(ids(all), [alice1.id, alice2.id, bob1.id, legacy.id]));

  // Both dimensions intersect rather than override.
  const aliceInA = await repo.list({ userId: "alice", workDir: workDirA });
  check(`${name}: list({userId, workDir}) intersects both`, same(ids(aliceInA), [alice1.id]));
  const anyoneInA = await repo.list({ workDir: workDirA });
  check(`${name}: list({workDir}) alone is unaffected by userId`, same(ids(anyoneInA), [alice1.id, bob1.id, legacy.id]));

  check(`${name}: list() for an unknown user is empty`, (await repo.list({ userId: "nobody" })).length === 0);

  // Forks stay in their user's partition.
  const inherited = await repo.fork(alice1.id);
  check(`${name}: fork inherits the source's userId`, (await repo.get(inherited.id))?.userId === "alice");
  const reassigned = await repo.fork(alice1.id, { userId: "bob" });
  check(`${name}: fork can be reassigned to another user`, (await repo.get(reassigned.id))?.userId === "bob");
  check(
    `${name}: an inherited fork shows up under the user's listing`,
    ids(await repo.list({ userId: "alice" })).includes(inherited.id),
  );

  check(`${name}: unscoped get() resolves another user's session`, (await repo.get(bob1.id))?.id === bob1.id);
  check(`${name}: unscoped open() resolves another user's session`, (await repo.open(bob1.id)) !== undefined);

  // Deleting drops it from the user's listing (Redis/Disk keep side indexes that must follow).
  await repo.delete(alice2.id);
  check(`${name}: delete removes the session from its user's listing`, !ids(await repo.list({ userId: "alice" })).includes(alice2.id));
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "af-user-id-e2e-"));
  try {
    await suite("memory", () => new MemorySessionRepository(), join(root, "wd-a"), join(root, "wd-b"));

    const home = join(root, "disk-home");
    await suite("disk", () => new DiskSessionRepository(home), join(root, "wd-a"), join(root, "wd-b"));

    // Disk keeps the user ID in the catalog journal, not only in the live map: a fresh repository
    // over the same home must still partition. This is what a restarted server does.
    const reopened = new DiskSessionRepository(home);
    const mine = await reopened.list({ userId: "alice" });
    const others = await reopened.list({ userId: "bob" });
    check("disk: userId survives a repository restart", mine.length > 0 && mine.every((s) => s.userId === "alice"));
    check(
      "disk: a restarted repository still separates users",
      others.length > 0 && !ids(mine).some((id) => ids(others).includes(id)),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const failed = checks.filter(([, passed]) => !passed);
  console.log(`\n${String(checks.length - failed.length)}/${String(checks.length)} checks passed`);
  if (failed.length > 0) {
    console.log("❌ FAILED:", failed.map(([label]) => label).join(", "));
    process.exit(1);
  }
  console.log("✅ E2E PASS — userId partitioning");
}

await main();
