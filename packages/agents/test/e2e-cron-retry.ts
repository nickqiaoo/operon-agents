/** A due job whose session cannot take it must not turn into one full session open per second. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionHostContext, ExtensionSessionState } from "../src/advanced.ts";
import { cronExtension } from "../src/advanced.ts";

const job = { id: "aaaa1111", sessionId: "s1", cron: "* * * * *", prompt: "hi", recurring: true, createdAt: Date.now() - 10 * 60_000 };

async function run(state: ExtensionSessionState | undefined, resume: () => Promise<never>, during: (service: { tick(): void }, counts: { asked: number; opened: number; warned: number }) => Promise<void>) {
  const counts = { asked: 0, opened: 0, warned: 0 };
  let saved: unknown = [job];
  const host = {
    warn: () => { counts.warned++; },
    sessionState: async () => { counts.asked++; return state; },
    resumeSession: async () => { counts.opened++; return resume(); },
  } as unknown as ExtensionHostContext;
  const service = await cronExtension({
    pollIntervalMs: 20,
    persistence: { load: async () => saved as never, save: async tasks => { saved = tasks; } },
  }).harness!(host) as unknown as { tick(): void; close(): Promise<void> };
  try { await during(service, counts); }
  finally { await service.close(); }
}

test("a session that fails to open is retried with a growing delay", () => run(
  { loaded: false, state: "idle" }, async () => { throw new Error("offline"); },
  async (service, counts) => {
    await sleep(600);
    assert.deepEqual([counts.opened, counts.warned], [1, 1]);
    await sleep(1_000);
    assert.equal(counts.opened, 2);
    await sleep(1_000);
    // The second wait is two seconds, so nothing yet. An explicit tick does not wait.
    assert.equal(counts.opened, 2);
    service.tick();
    await sleep(20);
    assert.equal(counts.opened, 3);
  },
));

test("a stored session waiting on a person is never opened for a job", () => run(
  { loaded: false, state: "interrupted" }, async () => { throw new Error("must stay closed"); },
  async (_service, counts) => {
    await sleep(500);
    assert.deepEqual(counts, { asked: 1, opened: 0, warned: 0 });
  },
));

test("a loaded busy session is polled without counting as activity", () => run(
  { loaded: true, state: "running" }, async () => { throw new Error("must not be touched"); },
  async (_service, counts) => {
    await sleep(300);
    assert(counts.asked > 3);
    assert.deepEqual([counts.opened, counts.warned], [0, 0]);
  },
));
