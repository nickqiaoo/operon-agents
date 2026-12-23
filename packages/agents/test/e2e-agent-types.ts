/** Agent types that come and go are announced as messages and leave the tools as they are. */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemorySessionRepository, type Message, type ResolvedAgentProfile, type SessionConfig } from "operon-agents-core";
import { defaultCapabilities } from "../src/advanced.ts";
import { createHarness } from "../src/index.ts";
import { fauxAssistantMessage, registerFauxProvider } from "./faux.ts";

const root = await mkdtemp(join(tmpdir(), "agent-types-"));
const textOf = (message: Message) => typeof message.content === "string" ? message.content
  : message.content.map((part) => part.type === "text" ? part.text : "").join("");
const listsIn = (messages: readonly Message[]) => messages.map(textOf).filter((text) => text.includes("gent types"));
const profile = (name: string, description: string): ResolvedAgentProfile => ({ name, description, systemPrompt: () => `You are ${name}.`, tools: ["Read"] });

async function typesAreMessages() {
  const faux = registerFauxProvider();
  const repository = new MemorySessionRepository();
  const seen: { tools: string; messages: readonly Message[] }[] = [];
  const open = async (id: string | undefined, types: ResolvedAgentProfile[], config: SessionConfig = {}) => {
    const { modelManager, config: base } = faux.harnessModel();
    const harness = createHarness({
      modelManager, config: { workDir: root, defaults: base.defaults },
      extraSubagentProfiles: Object.fromEntries(types.map((type) => [type.name, type])),
      infrastructure: async () => ({ sessionRepository: repository }),
      sessionCapabilities: (ctx) => [...defaultCapabilities(ctx), {
        name: "spy", hooks: { beforeModelRequest: async ({ request }) => { seen.push({ tools: JSON.stringify(request.tools), messages: [...request.messages] }); return undefined; } },
      }],
    });
    const session = id === undefined ? await harness.sessions.create({ config }) : await harness.sessions.resume(id);
    return {
      session, close: () => harness.close(),
      async ask(text: string) {
        faux.appendResponses([fauxAssistantMessage("ok")]);
        assert.equal((await session.prompt(text)).status, "completed");
        return seen.at(-1)!;
      },
    };
  };
  let at = await open(undefined, [profile("alpha", "First."), profile("beta", "Second.")]);
  const { id } = at.session;
  const first = await at.ask("hi");
  assert.ok(first.tools.includes('"Agent"') && first.tools.includes('"Workflow"') && !first.tools.includes("First."));
  assert.equal(listsIn(first.messages).length, 1);
  assert.match(listsIn(first.messages)[0]!, /Available agent types:\n[\s\S]*- alpha: First\.\n- beta: Second\./);
  assert.equal(listsIn((await at.ask("again")).messages).length, 1);
  await at.close();

  at = await open(id, [profile("alpha", "Changed."), profile("gamma", "Third.")]);
  const second = await at.ask("back");
  assert.equal(second.tools, first.tools);
  assert.deepEqual(second.messages.slice(0, first.messages.length), first.messages);
  const note = listsIn(second.messages)[1]!;
  assert.match(note, /now available as well:\n- gamma: Third\.\n\n.*new description:\n- alpha: Changed\.\n\n.*no longer available\..*\n- beta\n/);
  assert.ok(!note.includes("explore"));
  assert.equal(listsIn((await at.ask("more")).messages).length, 2);

  // A compaction drops the list, and the next request has it again, whole.
  at.session.compaction.request();
  faux.appendResponses([fauxAssistantMessage("SUMMARY")]);
  const compacted = await at.ask("go on");
  assert.equal(compacted.tools, first.tools);
  const told = listsIn(compacted.messages).join("\n");
  for (const line of ["- alpha: Changed.", "- gamma: Third.", "- explore: "]) assert.ok(told.includes(line), line);
  await at.close();

  // Nothing to start, nothing to say.
  at = await open(undefined, [], { disabledTools: ["Agent", "Workflow"] });
  assert.equal(listsIn((await at.ask("hi")).messages).length, 0);
  await at.close();
}

try {
  await typesAreMessages();
  console.log("✅ typesAreMessages");
} finally {
  await rm(root, { recursive: true, force: true });
}
