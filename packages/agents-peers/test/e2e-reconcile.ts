/** Keep old team cards, drop legacy mail and replay outstanding local deliveries on startup. */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarness } from "operon-agents";
import { DiskSessionRepository } from "operon-agents/advanced";
import { fauxAssistantMessage, registerFauxProvider } from "../../agents/test/faux.ts";
import { fileStore, localRuntime, peers, PEERS_SERVICE } from "../src/index.ts";
import type { PeerNetworkHandle } from "../src/index.ts";

const dir = await mkdtemp(join(tmpdir(), "peers-file-"));
const faux = registerFauxProvider();
let active: ReturnType<typeof createHarness> | undefined;
const boot = () => {
  const harness = createHarness({
    ...faux.harnessModel(), infrastructure: () => ({ sessionRepository: new DiskSessionRepository(join(dir, "sessions")) }),
    extensions: [peers({ runtime: localRuntime(), store: fileStore(dir) })],
  });
  active = harness;
  return { harness, net: harness.services.handle<PeerNetworkHandle>(PEERS_SERVICE) };
};
const mailbox = join(dir, "mailbox.json");
const cards = join(dir, "cards.json");
try {
  const before = boot();
  const { id: alice } = await before.harness.sessions.create();
  const { id: bob } = await before.harness.sessions.create();
  const { id: otherBob } = await before.harness.sessions.create();
  await before.harness.close();
  const label = `team:${alice}:login`;
  const other = `team:${alice}:signup`;
  await writeFile(cards, JSON.stringify({
    [alice]: { type: "lead", labels: [label, other] },
    [other + "/bob"]: { type: "dba", labels: [other], name: "bob", sessionId: otherBob },
    [label + "/bob"]: { type: "dba", description: "Postgres tuning", labels: [label], name: "bob", sessionId: bob },
  }));
  await writeFile(mailbox, JSON.stringify({
    gone: [{ messageId: "orphan", from: other + "/bob", to: "gone", content: "ORPHAN", queuedAt: Date.now() }],
    [alice]: [{ messageId: "pm_report", from: other + "/bob", to: alice, content: "REPORT", queuedAt: Date.now() }],
    [label + "/bob"]: [{ messageId: "pm_old", from: alice, to: label + "/bob", content: "OLD", queuedAt: Date.now() }],
  }));
  const { harness, net } = boot();
  const row = await net.getAgent(label + "/bob");
  assert.equal(row?.sessionId, bob);
  assert.equal(row?.status, "parked");
  assert.equal(row?.description, "Postgres tuning");
  assert.equal((await net.getAgent(other + "/bob"))?.sessionId, otherBob);
  await net.reconcile();
  assert.equal(await readFile(mailbox, "utf8"), "{}");
  assert.equal(harness.sessions.get(alice), undefined);
  assert.equal(harness.sessions.get(bob), undefined);

  const session = await harness.sessions.resume(bob);
  const gate = session.holdAtBoundary();
  const receipt = await net.send({ sessionId: alice, address: "main", invocationId: "task", turnId: "turn" },
    { to: "login/bob", message: "SURVIVED_THE_CRASH", mode: "steer", replyTo: "pm_report" });
  assert.equal(receipt.status, "delivered");
  assert.equal(session.status.hasQueuedMessages, true);
  await harness.close();
  gate.release();
  const [pending] = JSON.parse(await readFile(mailbox, "utf8"))[bob];
  assert.equal(pending.messageId, receipt.messageId);
  assert.equal(pending.mode, "steer");
  assert.equal(pending.address, "main");
  await writeFile(mailbox, JSON.stringify({ [bob]: [
    { ...pending, messageId: "stale", address: "main/coder-1", content: "FINISHED_CHILD" },
    pending,
  ] }));

  const after = boot();
  faux.setResponses([fauxAssistantMessage("received", { stopReason: "stop" })]);
  await after.net.reconcile();
  const resumed = after.harness.sessions.get(bob)!;
  await resumed.whenIdle();
  await resumed.close();
  assert.equal(await readFile(mailbox, "utf8"), "{}");
  const history = await after.net.getMemberHistory(row!.agentId);
  const received = history.items.filter(item => item.kind === "message" && item.origin?.kind === "external");
  assert.equal(received.length, 1);
  const item = received[0]!;
  assert(item.kind === "message" && item.origin?.kind === "external");
  assert.equal(item.origin.actor, "login/lead");
  assert.equal(item.origin.replyTo, "pm_report");
  assert.equal(item.origin.steerId, receipt.messageId);
  assert.match(JSON.stringify(item), /SURVIVED_THE_CRASH/);
  assert.match(await readFile(cards, "utf8"), /Postgres tuning/);
  console.log("PASS old cards, legacy mail discarded and current mail replayed on restart");
} finally {
  await active?.close();
  faux.unregister();
  await rm(dir, { recursive: true, force: true });
}
