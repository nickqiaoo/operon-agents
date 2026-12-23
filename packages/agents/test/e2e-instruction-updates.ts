/**
 * Instructions that change between two opens of one session: the date, AGENTS.md and
 * `appendSystemPrompt`. By default the system prompt stays byte-identical, so the
 * provider's cached prefix holds, and a message says what changed.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineAgent, LocalEnvironment, MemorySessionRepository, type Environment, type Message, type SessionConfig } from "operon-agents-core";
import { createHarness, createLocalHarness, type SessionBindings } from "../src/index.ts";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "./faux.ts";

const root = await mkdtemp(join(tmpdir(), "instruction-updates-"));
process.env.HOME = process.env.USERPROFILE = join(root, "home");
await mkdir(process.env.HOME, { recursive: true });

interface Seen { readonly system: string; readonly messages: readonly Message[] }

const NOTE = "Some of your instructions changed";
const textOf = (message: Message) => typeof message.content === "string" ? message.content
  : message.content.map((part) => part.type === "text" ? part.text : "").join("");
const notesIn = (seen: Seen) => seen.messages.map(textOf).filter((text) => text.includes(NOTE));

/** One host over one store. `open` stands for a new process: nothing in memory survives it. */
async function host(name: string) {
  const faux = registerFauxProvider();
  const workDir = join(root, name, "repo");
  const file = join(workDir, "AGENTS.md");
  await mkdir(workDir, { recursive: true });
  const repository = new MemorySessionRepository();
  const seen: Seen[] = [];
  return {
    faux, workDir, file, repository, seen,
    last: () => seen.at(-1)!,
    async open(id: string | undefined, { defaults, own, fork, ...bindings }: SessionBindings & {
      /** The harness defaults of this process. */
      defaults?: Pick<SessionConfig, "appendSystemPrompt" | "instructionUpdates">;
      /** The session's own configuration. */
      own?: SessionConfig;
      fork?: boolean;
    }) {
      const { modelManager, config } = faux.harnessModel();
      const harness = createHarness({
        modelManager, config: { workDir, defaults: { ...config.defaults, permission: { mode: "manual" }, ...defaults } },
        infrastructure: async () => ({ sessionRepository: repository }),
      });
      const session = id === undefined ? await harness.sessions.create({ config: own, bindings })
        : fork ? await harness.sessions.fork(id, { bindings })
        : await harness.sessions.resume(id, { bindings, ...(own ? { replaceConfig: own } : {}) });
      session.core.events.subscribe((event) => {
        if (event.type === "model.request") seen.push({ system: event.system ?? "", messages: event.messages });
      });
      const ask = async (text: string, answer = fauxAssistantMessage("ok")) => {
        faux.appendResponses([answer]);
        const result = await session.prompt(text);
        assert.equal(result.status, "completed", JSON.stringify(result));
        return seen.at(-1)!;
      };
      return { session, ask, close: () => harness.close() };
    },
  };
}

async function appendByDefault() {
  const h = await host("append");
  await writeFile(h.file, "PROJECT-ONE");
  let open = await h.open(undefined, { defaults: { appendSystemPrompt: "HOST-ONE\nstay kind" } });
  const { id } = open.session;
  const first = await open.ask("hi");
  assert.match(first.system, /PROJECT-ONE[\s\S]*HOST-ONE\nstay kind/);
  assert.equal(notesIn(first).length, 0);
  // An edit under a live session waits for the next open, as before.
  await writeFile(h.file, "PROJECT-TWO");
  assert.equal(notesIn(await open.ask("again")).length, 0);
  await open.close();

  // The harness default was not stored with the session, so this is the current one.
  open = await h.open(id, { defaults: { appendSystemPrompt: "HOST-TWO" } });
  const second = await open.ask("back");
  assert.equal(second.system, first.system);
  assert.deepEqual(second.messages.slice(0, first.messages.length), first.messages);
  const [note] = notesIn(second);
  assert.equal(notesIn(second).length, 1);
  assert.ok(note!.includes(`Contents of ${h.file}:\nPROJECT-TWO`));
  assert.ok(note!.includes('The instructions beginning "HOST-ONE" now read:\nHOST-TWO'));
  assert.ok(!note!.includes("Today's date"));
  // After the user's message, where every reminder goes.
  assert.equal(textOf(second.messages.at(-2)!), "back");
  assert.equal(notesIn(await open.ask("more")).length, 1);
  await open.close();

  // Nothing new since the note: nothing to say.
  open = await h.open(id, { defaults: { appendSystemPrompt: "HOST-TWO" } });
  const third = await open.ask("still here");
  assert.equal(third.system, first.system);
  assert.equal(notesIn(third).length, 1);
  await open.close();

  // Changed back, and taken away: both are changes to what the model last read.
  await writeFile(h.file, "PROJECT-ONE");
  open = await h.open(id, {});
  const fourth = await open.ask("reverted");
  assert.equal(fourth.system, first.system);
  assert.ok(notesIn(fourth)[1]!.includes("PROJECT-ONE"));
  assert.ok(notesIn(fourth)[1]!.includes('The instructions beginning "HOST-ONE" no longer apply.'));
  await open.close();

  await rm(h.file);
  open = await h.open(id, {});
  assert.ok(notesIn(await open.ask("deleted"))[2]!.includes(`${h.file} is gone.`));
  await open.close();

  // A fork continues the same conversation, so it keeps the same prefix.
  open = await h.open(id, { fork: true });
  const forked = await open.ask("forked");
  assert.equal(forked.system, first.system);
  assert.equal(notesIn(forked).length, 3);
  await open.close();
}

async function ownInsteadOfDefault() {
  const h = await host("own");
  for (const [own, expected] of [["OWN-ONE", "OWN-ONE"], ["", undefined]] as const) {
    let open = await h.open(undefined, { defaults: { appendSystemPrompt: "HOST-ONE" }, own: { appendSystemPrompt: own } });
    const { id } = open.session;
    const first = await open.ask("hi");
    assert.ok(!first.system.includes("HOST-ONE"));
    if (expected) assert.ok(first.system.includes(expected));
    await open.close();
    // Its own text is stored with it, so another default is no news to it.
    open = await h.open(id, { defaults: { appendSystemPrompt: "HOST-TWO" } });
    const second = await open.ask("back");
    assert.equal(second.system, first.system);
    assert.equal(notesIn(second).length, 0);
    await open.close();
  }
}

async function compactionTakesItUp() {
  const h = await host("compaction");
  await writeFile(h.file, "PROJECT-ONE");
  let open = await h.open(undefined, { defaults: { appendSystemPrompt: "HOST-ONE" } });
  const { id } = open.session;
  const first = await open.ask("hi");
  await open.close();
  await writeFile(h.file, "PROJECT-TWO");
  open = await h.open(id, { defaults: { appendSystemPrompt: "HOST-TWO" } });
  assert.equal((await open.ask("back")).system, first.system);
  open.session.compaction.request();
  h.faux.appendResponses([fauxAssistantMessage("SUMMARY"), fauxAssistantMessage("done")]);
  await open.session.prompt("go on");
  // The very request that follows the compaction runs on the new prompt.
  const compacted = h.last();
  assert.ok(compacted.messages.some((message) => textOf(message).includes("SUMMARY")));
  assert.ok(compacted.system.includes("PROJECT-TWO") && compacted.system.includes("HOST-TWO"));
  assert.ok(!compacted.system.includes("-ONE"));
  // The recent messages it keeps may hold the note. It says what the prompt now says: nothing to add.
  assert.equal(notesIn(compacted).length, 1);
  await open.close();
  open = await h.open(id, { defaults: { appendSystemPrompt: "HOST-TWO" } });
  const after = await open.ask("later");
  assert.equal(after.system, compacted.system);
  assert.equal(notesIn(after).length, 1);
  await open.close();
  // A kept note that is out of date is corrected, though the prompt never said anything else.
  open = await h.open(id, { defaults: { appendSystemPrompt: "HOST-ONE", instructionUpdates: "replace" } });
  const replaced = await open.ask("replaced");
  assert.ok(replaced.system.includes("HOST-ONE"));
  assert.ok(notesIn(replaced)[1]!.includes("HOST-ONE"));
  await open.close();
}

async function otherPolicies() {
  for (const instructionUpdates of ["replace", "keep"] as const) {
    const h = await host(instructionUpdates);
    let open = await h.open(undefined, { defaults: { appendSystemPrompt: "HOST-ONE", instructionUpdates } });
    const { id } = open.session;
    const first = await open.ask("hi");
    await open.close();
    open = await h.open(id, { defaults: { appendSystemPrompt: "HOST-TWO", instructionUpdates } });
    const second = await open.ask("back");
    assert.equal(notesIn(second).length, 0);
    assert.equal(second.system, instructionUpdates === "keep" ? first.system : first.system.replace("HOST-ONE", "HOST-TWO"));
    await open.close();
    // The host may change its mind: only what the model has not read is announced.
    open = await h.open(id, { defaults: { appendSystemPrompt: "HOST-TWO" } });
    assert.equal(notesIn(await open.ask("default")).length, instructionUpdates === "keep" ? 1 : 0);
    await open.close();
  }
}

async function dateChanges() {
  const h = await host("date");
  let open = await h.open(undefined, {});
  const { id } = open.session;
  const first = await open.ask("hi");
  await open.close();
  const RealDate = Date;
  globalThis.Date = class extends RealDate {
    constructor(...args: [] | [number]) { super(args.length === 0 ? RealDate.now() + 3 * 86_400_000 : args[0]); }
  } as DateConstructor;
  try { open = await h.open(id, {}); }
  finally { globalThis.Date = RealDate; }
  const second = await open.ask("days later");
  assert.equal(second.system, first.system);
  assert.match(notesIn(second)[0]!, /applies\.\n\nToday's date is now \d{4}-\d{2}-\d{2}\.\n/);
  await open.close();
}

async function unreachableIsNotDeleted() {
  const h = await host("unreachable");
  await writeFile(h.file, "PROJECT-ONE");
  let down = false;
  const environment = (): Environment => {
    const local = new LocalEnvironment(h.workDir);
    return new Proxy(local, {
      get(target, key) {
        if (key === "files" && down) return new Proxy(target.files, { get: () => async () => { throw new Error("sandbox unreachable"); } });
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value === "function" ? value.bind(target) as unknown : value;
      },
    });
  };
  let open = await h.open(undefined, { environment: environment() });
  const { id } = open.session;
  const first = await open.ask("hi");
  assert.ok(first.system.includes("PROJECT-ONE"));
  await open.close();
  down = true;
  open = await h.open(id, { environment: environment() });
  const second = await open.ask("back");
  assert.equal(second.system, first.system);
  assert.equal(notesIn(second).length, 0);
  // Even when the prompt is made anew.
  open.session.compaction.request();
  h.faux.appendResponses([fauxAssistantMessage("SUMMARY"), fauxAssistantMessage("done")]);
  await open.session.prompt("go on");
  assert.ok(h.last().system.includes("PROJECT-ONE"));
  await open.close();
}

async function customAgents() {
  // An agent that renders no project instructions is not told about them.
  const h = await host("custom");
  await writeFile(h.file, "PROJECT-ONE");
  const agent = (instructions: string) => defineAgent({ name: "custom", instructions, model: h.faux.getChatModel()! });
  let open = await h.open(undefined, { agent: agent("You are custom.") });
  const { id } = open.session;
  assert.equal((await open.ask("hi")).system, "You are custom.");
  await open.close();
  await writeFile(h.file, "PROJECT-TWO");
  open = await h.open(id, { agent: agent("You are custom.") });
  assert.equal(notesIn(await open.ask("back")).length, 0);
  await open.close();
  // A different agent is a different prompt. There is nothing left to protect.
  open = await h.open(id, { agent: agent("You are new.") });
  const third = await open.ask("switched");
  assert.equal(third.system, "You are new.");
  assert.equal(notesIn(third).length, 0);
  await open.close();
}

async function pausedTurn() {
  // The note cannot go between a tool call and its result. It comes with the next message.
  const h = await host("paused");
  let open = await h.open(undefined, { defaults: { appendSystemPrompt: "HOST-ONE" } });
  const { id } = open.session;
  h.faux.appendResponses([fauxAssistantMessage(fauxToolCall("Write", { path: join(h.workDir, "out.txt"), content: "x" }), { stopReason: "toolUse" })]);
  assert.equal((await open.session.prompt("go")).status, "interrupted");
  const first = h.last();
  await open.close();
  open = await h.open(id, { defaults: { appendSystemPrompt: "HOST-TWO" } });
  const [pending] = await open.session.pendingInterruptions();
  h.faux.appendResponses([fauxAssistantMessage("done")]);
  assert.equal((await open.session.respond({ [pending!.toolCallId]: { decision: "approved" } })).status, "completed");
  assert.equal(h.last().system, first.system);
  assert.equal(notesIn(h.last()).length, 0);
  assert.equal(h.last().messages.at(-1)!.role, "toolResult");
  assert.equal(notesIn(await open.ask("next")).length, 1);
  await open.close();
}

async function onDisk() {
  const faux = registerFauxProvider();
  const workDir = join(root, "disk", "repo");
  await mkdir(workDir, { recursive: true });
  await writeFile(join(workDir, "AGENTS.md"), "PROJECT-ONE");
  const seen: Seen[] = [];
  let id: string | undefined;
  for (const text of ["PROJECT-ONE", "PROJECT-TWO"]) {
    await writeFile(join(workDir, "AGENTS.md"), text);
    const { modelManager, config } = faux.harnessModel();
    const harness = await createLocalHarness({ modelManager, config: { workDir, ...config }, homeDir: join(root, "disk", "state"), loadDiskProfiles: false });
    const session = id === undefined ? await harness.sessions.create() : await harness.sessions.resume(id);
    id = session.id;
    session.core.events.subscribe((event) => {
      if (event.type === "model.request") seen.push({ system: event.system ?? "", messages: event.messages });
    });
    faux.appendResponses([fauxAssistantMessage("ok")]);
    await session.prompt(text);
    await harness.close();
  }
  assert.equal(seen[1]!.system, seen[0]!.system);
  assert.ok(notesIn(seen[1]!)[0]!.includes("PROJECT-TWO"));
}

try {
  for (const test of [
    appendByDefault, ownInsteadOfDefault, compactionTakesItUp, otherPolicies, dateChanges, unreachableIsNotDeleted,
    customAgents, pausedTurn, onDisk,
  ]) {
    await test();
    console.log(`✅ ${test.name}`);
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
