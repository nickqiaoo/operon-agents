/**
 * Fleet accounting and the ceiling built on it.
 *
 * `maxTurns` bounds one agent. It cannot stop ten agents each burning their own budget, and it
 * cannot see that they kept waking each other to do it — peer messaging spends money without
 * anyone prompting. So the network measures, and the measurement is what the budget acts on.
 */
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "../../agents/test/faux.ts";
import { createHarness } from "operon-agents";
import { PEERS_SERVICE, peers, localRuntime, memoryStore } from "../src/index.ts";
import type { PeerNetworkHandle, PeerOptions } from "../src/index.ts";


const checks: Array<[string, boolean]> = [];
function check(label: string, ok: boolean): void {
  checks.push([label, ok]);
  console.log(ok ? `✅ ${label}` : `❌ ${label}`);
}

async function settle(): Promise<void> {
  for (let i = 0; i < 25; i++) await new Promise((resolve) => setTimeout(resolve, 10));
}

async function main(): Promise<void> {
  const faux = registerFauxProvider();
  /** One harness per scenario, the network reached through its handle like any host would. */
  const open = (options: Omit<PeerOptions, "runtime" | "store">) => {
    const harness = createHarness({
    ...faux.harnessModel(),
    extensions: [peers({ runtime: localRuntime(), store: memoryStore(), ...options })],
    config: { defaults: { ...faux.harnessModel().config.defaults, permission: { mode: "yolo" } } }
  });
    return { harness, net: harness.services.handle<PeerNetworkHandle>(PEERS_SERVICE) };
  };

  // ── Accounting ──
  {
    const { harness, net } = open({});
    const alice = await harness.sessions.create();
    const bob = await harness.sessions.create();
    const team = await net.createTeam({ name: "t" });
    await net.addMember(team.id, { sessionId: alice.id, name: "alice" });
    await net.addMember(team.id, { sessionId: bob.id, name: "bob" });

    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("Hub", { op: "send", to: "bob", message: "one" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("sent", { stopReason: "stop" }),
      fauxAssistantMessage("bob replies", { stopReason: "stop" }),
    ]);
    await alice.prompt("ping bob");
    await settle();

    const stats = await net.stats(team.id);
    const aliceRow = stats.agents.find((a) => a.agentId === "team:host:t/alice");
    const bobRow = stats.agents.find((a) => a.agentId === "team:host:t/bob");

    check("stats: the sender is credited with the send", aliceRow?.messagesSent === 1);
    check("stats: the recipient with the receipt", bobRow?.messagesReceived === 1);
    check("stats: an idle recipient counts as a wake", bobRow?.wakes === 1);
    check("stats: token usage is attributed per agent", (aliceRow?.totalTokens ?? 0) > 0 && (bobRow?.totalTokens ?? 0) > 0);
    check("stats: totals aggregate across the fleet", stats.totals.totalTokens === stats.agents.reduce((n, a) => n + a.totalTokens, 0));
    // `usage.updated` reports a run's RUNNING TOTAL; summing raw events would double-count.
    const beforeSecondPrompt = (await net.stats(team.id)).totals.totalTokens;
    faux.setResponses([fauxAssistantMessage("just talking", { stopReason: "stop" })]);
    await alice.prompt("say something");
    await settle();
    const afterSecondPrompt = (await net.stats(team.id)).totals.totalTokens;
    check("stats: a second run adds a delta, not a duplicate total", afterSecondPrompt > beforeSecondPrompt && afterSecondPrompt < beforeSecondPrompt * 3);

    await harness.close();
  }

  // ── Only teammates are metered ──
  // Every ordinary session mounts the Team side. Its own conversation is not team spend: metering
  // it exhausted the fleet budget on a machine that had never sent a peer message.
  {
    const { harness, net } = open({});
    const team = await net.createTeam({ name: "other" });
    const lead = await harness.sessions.create();
    faux.setResponses([fauxAssistantMessage("just an ordinary chat", { stopReason: "stop" })]);
    await lead.prompt("hello");
    await settle();
    const stats = await net.stats(team.id);
    check("metering: an ordinary session's tokens are not fleet spend", stats.totals.totalTokens === 0);

    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("Team", { op: "create", name: "t" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("team formed", { stopReason: "stop" }),
    ]);
    await lead.prompt("form a team");
    await settle();
    check("metering: nor a lead's, once it has formed a team", (await net.stats(`team:${lead.id}:t`)).totals.totalTokens === 0);

    await harness.close();
  }

  // ── The ceiling ──
  {
    const { harness, net } = open({ budget: { maxWakes: 1 } });
    const alice = await harness.sessions.create();
    const bob = await harness.sessions.create();
    const team = await net.createTeam({ name: "t" });
    await net.addMember(team.id, { sessionId: alice.id, name: "alice" });
    await net.addMember(team.id, { sessionId: bob.id, name: "bob" });

    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("Hub", { op: "send", to: "bob", message: "first" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("sent one", { stopReason: "stop" }),
      fauxAssistantMessage("bob replies", { stopReason: "stop" }),
    ]);
    const first = await alice.prompt("ping bob");
    await settle();
    check("budget: the first send goes through", JSON.stringify(first.messages).includes("delivered"));
    check("budget: and consumed the wake allowance", (await net.stats(team.id)).totals.wakes === 1);

    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("Hub", { op: "send", to: "bob", message: "second" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("could not send", { stopReason: "stop" }),
    ]);
    const second = await alice.prompt("ping bob again");
    await settle();
    const transcript = JSON.stringify(second.messages);
    check("budget: the next send is refused once the ceiling is reached", transcript.includes("quota_exceeded"));
    check("budget: with the reason spelled out", transcript.includes("wake budget"));
    // The point of pausing rather than aborting: the agent still finished its own turn.
    check("budget: the sender's own run still completed", second.status === "completed");

    await harness.close();
  }

  faux.unregister();
  const failed = checks.filter(([, ok]) => !ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} passed`);
  if (failed.length > 0) process.exit(1);
}

await main();
