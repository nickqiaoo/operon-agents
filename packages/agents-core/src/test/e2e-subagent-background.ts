/**
 * Background work inside a subagent, and subagents continued in the background.
 *
 * A subagent that ends its turn is gone: nothing wakes it later. So the notice of a task it
 * started has to reach IT, while it still runs, and it must not finish while that notice is
 * outstanding — "started the build, waiting for it" is not an answer.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, openTestSession, registerFauxProvider, testRunner } from "./faux.ts";
import { BackgroundManager, LocalEnvironment, MemoryStore, backgroundCapability, bashTool, defineAgent } from "../index.ts";
import type { AgentEvent, AssistantMessage, Message } from "../index.ts";
import { ListenerSink } from "../events/index.ts";

const checks: Array<[string, boolean]> = [];
function check(label: string, ok: boolean): void {
  checks.push([label, ok]);
  console.log(ok ? `✅ ${label}` : `❌ ${label}`);
}
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const text = (message: Message | undefined): string =>
  message === undefined ? "" : typeof message.content === "string" ? message.content : message.content.map((c) => (c.type === "text" ? c.text : "")).join("");
const say = (words: string): AssistantMessage => fauxAssistantMessage(words, { stopReason: "stop" });
const call = (name: string, args: Record<string, unknown>): AssistantMessage => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

type Reply = (messages: readonly Message[]) => AssistantMessage | Promise<AssistantMessage>;

/** One model for both agents; each request is answered by whose conversation it belongs to. */
async function setup(options: { child: Reply; main: Reply; commandWaitMs?: number }) {
  const dir = mkdtempSync(join(tmpdir(), "e2e-subagent-background-"));
  const faux = registerFauxProvider();
  faux.setResponses(Array.from({ length: 30 }, () => (context: { messages: readonly Message[] }) => {
    // The list of agent types follows the first prompt. The scripts go by what was asked.
    const messages = context.messages.filter((m) => (m as { role: string }).role !== "system" && !text(m).includes("Available agent types"));
    return (text(messages[0]).includes("CHILD") ? options.child : options.main)(messages);
  }) as never);
  const model = faux.getChatModel()!;
  const worker = defineAgent({ name: "worker", model, instructions: "w", tools: [bashTool] });
  const main = defineAgent({ name: "main", model, instructions: "m", subagents: [worker] });
  const background = new BackgroundManager({ ...(options.commandWaitMs !== undefined ? { commandWaitMs: options.commandWaitMs } : {}) });
  const events = new ListenerSink();
  const notices: Array<{ address: string; text: string }> = [];
  events.subscribe((event: AgentEvent) => {
    if (event.type === "message.appended" && event.origin?.kind === "background_task") notices.push({ address: event.address ?? "", text: text(event.message) });
  });
  const session = await openTestSession({
    store: new MemoryStore(), events, environment: new LocalEnvironment(dir),
    capabilities: [backgroundCapability(background)], permission: { mode: "yolo" },
  });
  const runner = testRunner({});
  return {
    session, background, notices,
    run: (prompt: string, signal?: AbortSignal) => runner.run(main, prompt, { session, ...(signal ? { signal } : {}) }),
    done: () => { faux.unregister(); rmSync(dir, { recursive: true, force: true }); },
  };
}

const spawn = (extra: Record<string, unknown> = {}): AssistantMessage =>
  call("Agent", { subagent_type: "worker", name: "w1", description: "d", prompt: "CHILD build it", ...extra });
const toolTexts = (messages: readonly Message[]): string => messages.filter((m) => m.role === "toolResult").map(text).join("\n");

async function waitsForItsOwnCommand(): Promise<void> {
  const t = await setup({
    main: (m) => (m.at(-1)!.role === "toolResult" ? say("main done") : spawn()),
    child: (m) => {
      if (m.length === 1) return call("Bash", { command: "sleep 0.5; echo BUILD OK", run_in_background: true });
      return m.at(-1)!.role === "toolResult" ? say("waiting for the build") : say("the build passed");
    },
  });
  const result = await t.run("go");
  check("the subagent answers after its command finished", toolTexts(result.messages).includes("the build passed"));
  check("its placeholder reply is not the answer", !toolTexts(result.messages).includes("waiting for the build"));
  check("the notice went to the subagent, once", t.notices.length === 1 && t.notices[0]!.address === "main/w1");
  check("the main inbox stays empty", !t.session.steer.hasItems());
  t.done();
}

async function doesNotWaitForAServer(): Promise<void> {
  const t = await setup({
    commandWaitMs: 150,
    main: (m) => {
      const last = m.at(-1)!;
      return last.role === "toolResult" || text(last).includes("Started by") ? say("main done") : spawn();
    },
    child: (m) => (m.length === 1 ? call("Bash", { command: "sleep 1.2", run_in_background: true }) : say("the server is up")),
  });
  const started = Date.now();
  const result = await t.run("go");
  check("a command that keeps running does not hold the subagent forever", Date.now() - started < 1100);
  check("the subagent's answer is kept", toolTexts(result.messages).includes("the server is up"));
  await sleep(1300);
  const queued = t.session.steer.queued().map((item) => text(item.message)).join("\n");
  check("a later notice goes to the agent that got the answer, naming who started it", queued.includes("Started by subagent w1, which has already finished."));
  t.done();
}

async function abortEndsTheWait(): Promise<void> {
  const t = await setup({
    main: () => spawn(),
    child: (m) => (m.length === 1 ? call("Bash", { command: "sleep 3", run_in_background: true }) : say("waiting")),
  });
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 400);
  const started = Date.now();
  const result = await t.run("go", abort.signal);
  check("aborting the run ends the wait", result.status === "aborted" && Date.now() - started < 2000);
  await t.background.stopAll?.("test over");
  t.done();
}

async function resumesInTheBackground(): Promise<void> {
  const t = await setup({
    main: (m) => {
      // The settle notice may sit behind the prompt.
      const last = m.at(-1)!.role === "user" ? text(m.findLast((x) => x.role === "user" && !text(x).includes("background-task-done"))) : "";
      if (last === "one") return spawn();
      if (last === "two") return call("Agent", { resume: "w1", description: "d", prompt: "CHILD again", run_in_background: true });
      if (last === "three") return call("Agent", { resume: "w1", description: "d", prompt: "CHILD third" });
      return say("ok");
    },
    child: (m) => {
      const last = text(m.at(-1));
      if (last === "CHILD again") return call("Bash", { command: "sleep 0.6" });
      return say(`reply ${String(m.filter((x) => x.role === "user").length)}`);
    },
  });
  await t.run("one");
  const resumed = await t.run("two");
  check("resume honours run_in_background", toolTexts(resumed.messages).includes("task_id:") && t.background.list().some((task) => task.kind === "agent"));
  const third = await t.run("three");
  check("an agent that is still running cannot be resumed", toolTexts(third.messages).includes('Agent "w1" is still running'));
  await sleep(900);
  const settled = t.background.list(false).find((task) => task.kind === "agent");
  check("the background resume continued the same conversation", settled?.kind === "agent" && settled.status === "completed" && settled.result === "reply 2");
  const again = await t.run("three");
  check("once it has finished it can be resumed", toolTexts(again.messages).includes("reply 3"));
  t.done();
}

async function messageRunningChild(mode: "steer" | "follow_up"): Promise<void> {
  let started!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  let release!: () => void;
  const finish = new Promise<void>(resolve => { release = resolve; });
  let heard = false;
  const t = await setup({
    main: async m => {
      if (m.length === 1) return spawn({ run_in_background: true });
      if (m.some(m => m.role === "toolResult" && m.toolName === "AgentSend")) return say("queued");
      await waiting;
      return call("AgentSend", { to: "w1", message: "amendment", mode });
    },
    child: async m => {
      if (m.length > 1) {
        heard = text(m.at(-1)) === "amendment";
        return say("revised");
      }
      started();
      await finish;
      return say("working");
    },
  });
  try {
    const result = await t.run("start");
    check(mode + ": the model can message a running child", toolTexts(result.messages).includes("Sent to w1"));
    release();
    for (let i = 0; i < 150 && t.background.list().length; i++) await sleep(10);
    const [task] = t.background.list(false);
    check(mode + ": the child saw the instruction and returned one result", heard && task?.kind === "agent" && task.result === "revised");
  } finally {
    release();
    t.done();
  }
}

await Promise.all([messageRunningChild("steer"), messageRunningChild("follow_up"), waitsForItsOwnCommand(), doesNotWaitForAServer(), abortEndsTheWait(), resumesInTheBackground()]);
const failed = checks.filter(([, ok]) => !ok).length;
console.log(`\n${String(checks.length - failed)}/${String(checks.length)} checks passed`);
process.exit(failed === 0 ? 0 : 1);
