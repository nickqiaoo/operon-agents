import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { call, fixture, say, tool } from "./peer-fixture.ts";
import type { PeerNetworkHandle, PeerReceipt } from "../src/index.ts";
import { PEERS_SERVICE } from "../src/index.ts";

type Fixture = Awaited<ReturnType<typeof fixture>>;
function accepted(receipt: PeerReceipt) {
  assert.equal(receipt.status, "delivered", JSON.stringify(receipt));
  return receipt.messageId;
}

async function childUsage(f: Fixture) {
  const usage: number[] = [];
  const off = f.harness.sessions.onOpened(session => session.onEvent(event => {
    if (event.type === "turn.step.completed" && event.usage) usage.push(event.usage.totalTokens);
  }));
  try {
    const id = await f.delegator();
    const team = await f.net.createTeam({ name: "metering" });
    await f.net.addMember(team.id, { sessionId: id, name: "writer" });
    f.steps.push(tool("Agent", { subagent_type: "reviewer", prompt: "check", description: "review" }),
      say("reviewer result"), say("done"));
    await f.user(id, "Run a review");
    await f.idle(id);
    assert.equal(usage.length, 3);
    assert(usage.every(n => n > 0));
    await f.restart();
    const stats = await f.net.stats(team.id);
    assert.deepEqual(stats.agents.map(a => a.agentId), [team.id + "/writer"]);
    assert.equal(stats.totals.totalTokens, usage.reduce((a, b) => a + b, 0));
    console.log("PASS member cost includes the reviewer's model step");
  } finally { off(); }
}

async function staffing(f: Fixture) {
  const lead = await f.create();
  const start = f.calls.length;
  f.steps.push(tool("Team", { op: "create", name: "login" }),
    tool("Team", { op: "spawn", type: "developer", name: "backend", prompt: "Build login" }));
  await f.user(lead, "Create the login team");
  await f.idle(lead);
  const backend = (await f.net.list()).find(m => m.name === "backend");
  assert(backend, JSON.stringify((await f.history(lead)).slice(-3)));
  await f.idle(backend.sessionId);
  assert(f.tools(f.calls[start]!).includes("Team"));
  assert(f.calls.slice(start + 1).some(c => f.tools(c).includes("Hub")));
  const first = (await f.inputs(backend.sessionId))[0]!;
  assert.equal(first.actor, "login/lead");
  assert(JSON.stringify(await f.history(lead)).includes(first.steerId!));
  const operation = call(lead);
  const request = { name: "tester", type: "developer", prompt: "Test login" };
  const count = async () => f.sessions ? (await f.sessions.list()).data.length : (await f.harness.sessions.list()).length;
  const initial = await count();
  const [tester, simultaneous] = await Promise.all([f.net.spawn(operation, request), f.net.spawn(operation, request)]);
  assert.deepEqual(tester, simultaneous);
  assert.equal(await count(), initial + 1, "one empty session for concurrent starts of one reservation");
  await f.idle(tester.sessionId);
  assert.deepEqual(await f.net.spawn(operation, request), tester);
  assert.equal((await f.inputs(tester.sessionId)).length, 1);
  assert.equal((await f.inputs(lead)).length, 0, "ordinary answers stay private");
  const m1 = accepted(await f.net.send(call(tester.sessionId), { to: "backend", message: "Which error code?" }));
  const m2 = accepted(await f.net.send(call(tester.sessionId), { to: "login/backend", message: "Which status?" }));
  await f.idle(backend.sessionId);
  const startReplies = f.calls.length;
  const out: string[] = [];
  for (const id of [m2, m1, m1]) {
    const op = call(backend.sessionId);
    const reply = { to: "tester", message: "reply " + out.length, replyTo: id };
    const receipt = await f.net.send(op, reply);
    out.push(accepted(receipt));
    if (f.sessions) assert.deepEqual(await f.net.send(op, reply), receipt);
  }
  await f.idle(tester.sessionId);
  const got = (await f.inputs(tester.sessionId)).slice(1);
  assert.deepEqual(got.map(r => r.steerId), out);
  assert.equal(new Set(out).size, 3);
  assert.deepEqual(got.map(r => r.replyTo), [m2, m1, m1]);
  assert(got.every(r => r.actor === "login/backend"));
  for (const r of got) {
    const tag = `<external-message source="peer" id="${r.steerId}" actor="login/backend" replyTo="${r.replyTo}">`;
    assert(f.calls.slice(startReplies).some(c => JSON.stringify(c.messages).includes(JSON.stringify(tag).slice(1, -1))));
  }
  for (const id of [tester.sessionId, backend.sessionId]) accepted(await f.net.send(call(id), { to: "lead", message: "ready" }));
  await f.idle(lead);
  assert.deepEqual((await f.inputs(lead)).map(m => m.actor), ["login/tester", "login/backend"]);
  await f.net.createTeam({ name: "checkout" }, call(lead));
  const other = await f.net.spawn(call(lead), { ...request, team: "checkout" });
  await f.idle(other.sessionId);
  const report = accepted(await f.net.send(call(other.sessionId), { to: "lead", message: "checkout ready" }));
  await f.idle(lead);
  assert.equal((await f.inputs(lead)).at(-1)?.actor, "checkout/tester");
  assert.equal((await f.net.send(call(lead), { to: "tester", message: "ambiguous" })).status, "failed");
  accepted(await f.net.send(call(lead), { to: "checkout/tester", message: "fix tests", replyTo: report }));
  await f.idle(other.sessionId);
  assert.equal((await f.inputs(other.sessionId)).at(-1)?.replyTo, report);
  console.log("PASS team staffing, direct reports, M2 then M1 twice, retry, duplicate names");
}

async function equalTeam(f: Fixture, name: string, manual = false) {
  const a = await f.create(), b = await f.create(manual);
  const team = await f.net.createTeam({ name });
  await f.net.addMember(team.id, { sessionId: a, name: "one" });
  await f.net.addMember(team.id, { sessionId: b, name: "two" });
  return { a, b, team };
}

async function equals(f: Fixture) {
  const a = await f.create();
  await f.user(a, "Existing conversation");
  await f.idle(a);
  const b = await f.create();
  const team = await f.net.createTeam({ name: "pair" });
  await f.net.addMember(team.id, { sessionId: a, name: "one" });
  await f.net.addMember(team.id, { sessionId: b, name: "two" });
  const original = accepted(await f.net.send(call(b), { to: "one", message: "hello" }));
  await f.idle(a);
  assert.match(JSON.stringify(await f.history(a)), /Existing conversation/);
  // Two steps with a reused provider ID must still produce two messages.
  const reply = (message: string) => tool("Hub", { op: "send", to: "two", message });
  f.steps.push(reply("A"), c => {
    if (JSON.stringify(c.messages).includes("Existing conversation")) return reply("B");
    f.steps.unshift(reply("B"));
    return say("ok");
  });
  await f.user(a, "Reply twice");
  await f.idle(a);
  await f.idle(b);
  assert.equal((await f.inputs(b)).length, 2, JSON.stringify((await f.history(a)).slice(-4)));
  await f.net.removeMember(team.id, "two");
  assert.equal((await f.net.send(call(b), { to: "one", message: "oops" })).status, "failed");
  const replacement = await f.create();
  await f.net.addMember(team.id, { sessionId: replacement, name: "two" });
  accepted(await f.net.send(call(a), { to: "two", message: "new topic", replyTo: original }));
  await f.idle(replacement);
  assert.equal((await f.inputs(replacement))[0]?.replyTo, original);
  await f.net.disbandTeam(team.id);
  assert.deepEqual(await f.net.visible(call(a)), []);
  assert.match(JSON.stringify(await f.history(a)), /Existing conversation/);
  console.log("PASS existing sessions, repeated provider ID, removal and disband");
}

async function joining(f: Fixture, stop: boolean) {
  const team = await f.net.createTeam({ name: stop ? "joining-stopped" : "joining" });
  const a = await f.create(), b = await f.create();
  await f.net.addMember(team.id, { sessionId: a, name: "one" });
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.steps.push(async (ctx, options) => {
    options?.signal?.addEventListener("abort", () => release.resolve(), { once: true });
    assert(f.tools(ctx).includes("Team"));
    started.resolve();
    await release.promise;
    return say("finishing");
  });
  const running = f.user(b, "running when joined");
  await started.promise;
  const join = () => f.net.addMember(team.id, { sessionId: b, name: "two" });
  try {
    await assert.rejects(Promise.race([join(), delay(1000)]), /busy.*later/i);
    assert.deepEqual(await f.net.visible(call(a)), []);
    if (stop) await f.stop(b);
  } finally { release.resolve(); await running; }
  await f.idle(b);
  if (stop) await f.restart();
  await join();
  const start = f.calls.length;
  f.steps.push(tool("Hub", { op: "send", to: "one", message: "answer" }));
  accepted(await f.net.send(call(a), { to: "two", message: "now reply" }));
  await f.idle(b);
  await f.idle(a);
  assert(f.tools(f.calls[start]!).includes("Hub"));
  assert.equal((await f.inputs(a)).length, 1);
  console.log("PASS busy join rejected, first delivery after joining has Hub");
}

async function modes(f: Fixture) {
  const { a, b } = await equalTeam(f, "timing");
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const start = f.calls.length;
  f.steps.push(async () => { started.resolve(); await release.promise; return say("first"); });
  const running = f.user(b, "hold the first answer");
  await started.promise;
  for (const mode of ["follow_up", "steer", "follow_up"] as const) {
    accepted(await f.net.send(call(a), { to: "two", message: "timing-" + mode, mode }));
  }
  if (f.work) await f.until(() => f.harness.sessions.get(b)?.status.hasQueuedMessages === true, "steer queued");
  release.resolve();
  await running;
  await f.idle(b);
  const seen = f.calls.slice(start).map(c => JSON.stringify(c.messages));
  assert.equal(seen.length, 3);
  assert.match(seen[1]!, /timing-steer/);
  assert.doesNotMatch(seen[1]!, /timing-follow_up/);
  assert.equal(seen[2]!.split("timing-follow_up").length, 3);
  console.log("PASS steer vs follow_up");
}

async function stopped(f: Fixture, peerWake: boolean) {
  const { a, b } = await equalTeam(f, peerWake ? "peer-wake" : "stopping");
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.steps.push(async (_ctx, options) => {
    options?.signal?.addEventListener("abort", () => release.resolve(), { once: true });
    started.resolve();
    await release.promise;
    return say("interrupted");
  });
  const running = f.user(b, "busy");
  await started.promise;
  const op = call(a);
  const args = { to: "two", message: "held" };
  const id = accepted(await f.net.send(op, args));
  const second = accepted(await f.net.send(call(a), { ...args, message: "also held", mode: "steer" }));
  if (f.work) await f.until(() => f.harness.sessions.get(b)?.status.hasQueuedMessages === true, "steer queued");
  await f.stop(b);
  await running;
  await f.idle(b);
  if (!f.sessions) {
    await f.until(async () => (await f.inputs(b)).length === 2, "local delivery after stop");
    assert.deepEqual((await f.inputs(b)).map(m => m.steerId).sort(), [id, second].sort());
    console.log("PASS queued local messages can start another turn after stop");
    return;
  }
  await f.restart();
  assert.equal(accepted(await f.net.send(op, args)), id);
  await delay(60);
  assert.equal((await f.inputs(b)).length, 0);
  const start = f.calls.length;
  const expected = [id, second];
  if (peerWake) expected.push(accepted(await f.net.send(call(a), { ...args, message: "start now" })));
  else await f.user(b, "continue");
  await f.idle(b);
  assert.deepEqual((await f.inputs(b)).map(m => m.steerId), expected);
  assert.equal(f.calls.length - start, 1, "held messages are batched with the new input");
  accepted(await f.net.send(call(b), { to: "one", message: "after restart" }));
  await f.idle(a);
  console.log("PASS stop, restart, retry without wake, next input exactly once");
}

async function approval(f: Fixture) {
  const { a, b } = await equalTeam(f, "approval", true);
  f.steps.push(tool("Hub", { op: "send", to: "one", message: "needs approval" }));
  await f.user(b, "request approval");
  await f.idle(b);
  accepted(await f.net.send(call(a), { to: "two", message: "while waiting" }));
  await delay(50);
  assert.equal((await f.inputs(b)).length, 0);
  await f.approve(b);
  await f.idle(b);
  await f.idle(a);
  await f.until(async () => (await f.inputs(b)).length === 1, "post-approval delivery");
  assert.equal((await f.inputs(a)).length, 1);
  console.log("PASS peer waits for real approval");
}

for (const managed of [false, true]) {
  console.log(managed ? "Managed" : "Local");
  await using f = await fixture(managed);
  await childUsage(f);
  await staffing(f);
  await equals(f);
  await joining(f, false);
  await joining(f, true);
  await modes(f);
  await stopped(f, false);
  if (managed) await stopped(f, true);
  await approval(f);
  if (managed) {
    const other = f.harness.services.handle<PeerNetworkHandle>(PEERS_SERVICE).asUser("bob");
    const member = (await f.net.list())[0]!;
    assert.deepEqual(await other.list(), []);
    await assert.rejects(other.getMemberHistory(member.agentId));
    assert.equal((await other.send(call(member.sessionId), { to: "backend", message: "fake" })).status, "failed");
    await assert.rejects(other.addMember((await other.createTeam({ name: "other" })).id, { sessionId: member.sessionId, name: "fake" }));
    await assert.rejects(f.net.createTeam({ name: "evil" }, { ...call(member.sessionId), address: "main/child" }));
    console.log("PASS single worker slot, worker change, user and root isolation");
  }
}

function failed(receipt: PeerReceipt, error: RegExp) {
  assert.equal(receipt.status, "failed", JSON.stringify(receipt));
  assert.match(receipt.detail, error);
}

async function atomicity(f: Fixture) {
  const sessionId = await f.create();
  const t = await f.net.createTeam({ name: "join-race" });
  const acquired = await Promise.allSettled([
    f.store.reserveMember({ teamId: t.id, operationId: "join", type: "member", sessionId, name: "winner" }),
    f.store.createTeam({
      id: "team:" + sessionId + ":lead-race", name: "lead-race",
      leader: { agentId: sessionId, sessionId, address: "main", type: "lead" },
    }),
  ]);
  assert.equal(acquired.filter(r => r.status === "fulfilled").length, 1, "a member cannot also be a leader");

  console.log("PASS exclusive team role");
}

async function failedCreation(f: Fixture) {
  const lead = await f.create();
  const team = await f.net.createTeam({ name: "failures" }, call(lead));
  const request = { name: "writer", type: "developer", prompt: "write" };
  const first = call(lead);
  const count = async () => f.sessions ? (await f.sessions.list()).data.length : (await f.harness.sessions.list()).length;
  const before = await count();
  await assert.rejects(f.net.spawn(first, { ...request, type: "broken" }), /creation failed/);
  await assert.rejects(f.net.spawn({ ...call(lead), turnId: first.turnId }, request), /outbound/);
  assert.deepEqual(await f.store.membersOf(team.id), []);
  await f.net.reconcile();
  assert.equal(await count(), before, "neither failure should create an empty session");
  const replacement = await f.net.spawn(call(lead), request);
  await f.idle(replacement.sessionId);
  await f.net.reconcile();
  assert.equal(await count(), before + 1);
  assert.deepEqual((await f.inputs(replacement.sessionId)).map(m => m.steerId), [replacement.messageId]);
  assert.equal((await f.net.stats(team.id)).totals.messagesSent, 2);
  console.log("PASS failed creation and quota rejection free the name without recovery");
}

async function limits(f: Fixture) {
  const { a, b, team } = await equalTeam(f, "bounded");
  const first = call(a);
  const send = (op = call(a)) => f.net.send(op, { to: "two", message: "hello" });
  accepted(await send(first));
  await f.idle(b);
  failed(await send({ ...call(a), turnId: first.turnId }), /outbound/);
  const race = await Promise.all([send(), send()]);
  assert.equal(race.filter(r => r.status === "delivered").length, 1);
  failed(race.find(r => r.status === "failed")!, /user message/);
  await f.idle(b);
  const other = await equalTeam(f, "independent");
  accepted(await f.net.send(call(other.a), { to: "two", message: "allowed" }));
  await f.idle(other.b);
  await f.user(other.b, "input for another team");
  await f.idle(other.b);
  failed(await send(), /user message/);
  await f.user(b, "reset this team");
  await f.idle(b);
  accepted(await send());
  await f.idle(b);
  failed(await send(), /wake budget/);
  failed(await send(first), /wake budget/);
  assert.equal((await f.net.stats(team.id)).totals.wakes, 3);
  const { usage } = say("expensive");
  await f.store.addCost(other.team.id, other.b, { ...usage, cost: { ...usage.cost, total: 100 } });
  failed(await f.net.send(call(other.a), { to: "two", message: "over budget" }), /cost budget/);
  console.log("PASS atomic per-turn, consecutive, user reset, team cost and wake budgets");

  const queue = await equalTeam(f, "queue");
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.steps.push(async () => { started.resolve(); await release.promise; return say("unblocked"); });
  const running = f.user(queue.b, "hold");
  await started.promise;
  let messageId;
  try {
    const enqueue = (message: string) => f.net.send(call(queue.a), { to: "two", message });
    const results = f.sessions ? [await enqueue("a"), await enqueue("b")] : await Promise.all([enqueue("a"), enqueue("b")]);
    messageId = accepted(results.find(r => r.status === "delivered")!);
    failed(results.find(r => r.status === "failed")!, /mailbox_full/);
    assert.equal((await f.net.stats(queue.team.id)).totals.messagesSent, 2);
    const disband = f.net.disbandTeam(queue.team.id);
    release.resolve();
    await disband;
    failed(await f.net.send(call(queue.a), { to: "two", message: "after removal" }), /not_visible/);
  } finally { release.resolve(); await running; }
  await f.idle(queue.b);
  assert.deepEqual((await f.inputs(queue.b)).map(i => i.steerId), [messageId]);
  console.log("PASS inbox capacity, rejected delivery charged and accepted mail survives disband");
}

async function creation(f: Fixture) {
  const sessions = f.sessions!;
  const lead = await f.create();
  const before = (await sessions.list({ limit: 1000 })).data.length;
  for (const step of [1, 2, 3, 4]) {
    const name = "crash-" + step;
    const team = await f.net.createTeam({ name }, call(lead));
    const task = "Do task " + step;
    const member = await f.store.reserveMember({
      teamId: team.id, name, type: "developer", prompt: task,
      operationId: "op-" + name, turnId: "turn-" + name,
    });
    if (step > 1) {
      const session = await sessions.create({ agent: "default", environment_id: "default", title: name },
        { operationId: "peer:" + member.id });
      if (step > 2) await f.store.bindMember(team.id, member.id, session.id);
      if (step > 3) {
        await sessions.deliverExternal(session.id, {
          type: "external.message", source: "peer", event_id: member.id, actor: name + "/lead", mode: "follow_up", text: task,
        });
        // Leave no budget after acceptance, then lose the receipt before markStarted.
        const { usage } = say("spent");
        await f.store.addCost(team.id, member.id, { ...usage, cost: { ...usage.cost, total: 100 } });
      }
    }
  }
  await f.restart();
  await Promise.all([f.net.reconcile(), f.net.reconcile()]);
  assert.deepEqual(await f.store.unfinishedMembers(), []);
  assert.equal((await sessions.list({ limit: 1000 })).data.length, before + 4);
  for (const step of [1, 2, 3, 4]) {
    const name = "crash-" + step;
    const rows = (await f.net.list()).filter(m => m.name === name);
    assert.equal(rows.length, 1);
    const id = rows[0]!.sessionId;
    await f.idle(id);
    const saved = await f.store.memberBySession(id);
    assert(saved?.messageId);
    assert.deepEqual((await f.inputs(id)).map(m => m.steerId), [saved.messageId]);
    assert.equal((await f.net.stats(saved.teamId)).totals.messagesSent, 1);
    const calls = f.calls.filter(c => JSON.stringify(c.messages).includes("Do task " + step));
    assert.equal(calls.length, 1);
    assert(f.tools(calls[0]!).includes("Hub"));
  }
  console.log("PASS recovery after reservation, creation, binding and lost receipt with no budget");
}

async function joinDuringClaim(f: Fixture) {
  const id = await f.create();
  const team = await f.net.createTeam({ name: "claimed" });
  const work = f.work!;
  const sender = await f.create();
  await f.net.addMember(team.id, { name: "sender", sessionId: sender });
  // A worker may hold the lease while the previous idle status is still public.
  const previous = (await work.acquire(id))!;
  await previous.release("failed");
  const lease = (await work.acquire(id))!;
  assert.equal((await f.sessions!.retrieve(id)).status, "idle");
  const join = () => f.net.addMember(team.id, { name: "claimed", sessionId: id });
  try {
    await assert.rejects(Promise.race([join(), delay(1000)]), /busy.*later/i);
    assert.equal(await f.store.memberBySession(id), undefined, "the lease must fence an apparently idle claim");
  } finally {
    await lease.release("idle");
  }
  await join();
  const start = f.calls.length;
  f.steps.push(tool("Hub", { op: "send", to: "sender", message: "answer" }));
  accepted(await f.net.send(call(sender), { to: "claimed", message: "now reply" }));
  await f.idle(id);
  await f.idle(sender);
  assert(f.tools(f.calls[start]!).includes("Hub"));
  assert.equal((await f.inputs(sender)).length, 1);
  console.log("PASS joining fails immediately under a worker lease");
}

async function roots(f: Fixture) {
  const root = await f.sessions!.create({ agent: "delegator", environment_id: "default" });
  const start = f.calls.length;
  f.steps.push(tool("Agent", { subagent_type: "reviewer", prompt: "review an API", description: "review" }),
    say("child answer"), say("review finished"));
  await f.user(root.id, "ask reviewer");
  await f.until(() => f.calls.length >= start + 3, "delegation");
  await f.idle(root.id);
  const parent = f.tools(f.calls[start]!);
  assert(parent.includes("Agent"));
  assert(parent.includes("Team"));
  const child = f.tools(f.calls[start + 1]!);
  assert(!child.includes("Team") && !child.includes("Hub"));
  const [childId] = await f.work!.tasks.childIds(root.id);
  assert(childId);
  await assert.rejects(f.net.createTeam({ name: "child" }, call(childId)));
  const team = await f.net.createTeam({ name: "roots" });
  await assert.rejects(f.net.addMember(team.id, { sessionId: childId, name: "child" }));
  console.log("PASS an actual Managed child has no Team or Hub and cannot join");
}

async function workers(f: Fixture) {
  const { a, b } = await equalTeam(f, "workers");
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.steps.push(async () => { started.resolve(); await release.promise; return say("finished"); });
  await f.user(a, "occupy first worker");
  await started.promise;
  try {
    const first = await f.anotherWorker();
    assert(first.harness.sessions.get(a));
    const before = f.calls.length;
    const id = accepted(await first.net.send(call(a), { to: "two", message: "other worker" }));
    await f.idle(b);
    assert.deepEqual((await f.inputs(b)).map(i => i.steerId), [id]);
    assert(f.tools(f.calls[before]!).includes("Hub"));
    assert(first.harness.sessions.get(a));
    accepted(await f.net.send(call(b), { to: "one", replyTo: id, message: "cross-worker answer" }));
  } finally { release.resolve(); }
  await f.idle(a);
  assert.equal((await f.inputs(a)).length, 1);
  console.log("PASS independent workers in both directions");
}

for (const managed of [false, true]) {
  await using f = await fixture(managed, {
    limits: { maxConsecutive: 2, maxOutboundPerTurn: 1, mailboxCapacity: 1 },
    budget: { maxWakes: 3, maxTotalCost: 100 },
  });
  await atomicity(f);
  await failedCreation(f);
  await limits(f);
  if (managed) {
    await creation(f);
    await joinDuringClaim(f);
    await roots(f);
    await workers(f);
  }
}
