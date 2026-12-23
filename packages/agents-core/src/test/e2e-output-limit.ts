/** A response that stops at the output limit is continued, not reported as an answer; and tool
 *  results are announced as they arrive. */
import { z } from "zod";
import { fauxAssistantMessage, fauxToolCall, openTestSession, registerFauxProvider, testRunner, type FauxResponseStep } from "./faux.ts";
import { defineAgent, defineTool, ListenerSink, ToolAccesses, type AgentEvent, type Message } from "../index.ts";

let failed = 0;
function check(label: string, ok: boolean, detail: unknown = ""): void {
  if (!ok) failed++;
  console.log(ok ? `✅ ${label}` : `❌ ${label} ${String(detail)}`);
}

const ran: string[] = [];
const sleep = defineTool({
  name: "Sleep",
  description: "Wait.",
  parameters: z.object({ ms: z.number() }),
  accesses: ToolAccesses.none(),
  execute: async ({ ms }) => {
    ran.push(String(ms));
    await new Promise((resolve) => setTimeout(resolve, ms));
    return `slept ${ms}`;
  },
});

async function run(responses: FauxResponseStep[], guardrail?: (output: string) => void) {
  const faux = registerFauxProvider();
  faux.setResponses(responses);
  const events: { readonly at: number; readonly event: AgentEvent }[] = [];
  const sink = new ListenerSink();
  sink.subscribe((event) => { events.push({ at: Date.now(), event }); });
  const session = await openTestSession({ events: sink, permission: { mode: "yolo" } });
  const agent = defineAgent({
    name: "a", model: faux.getChatModel(), instructions: "x", tools: [sleep],
    ...(guardrail ? { guardrails: { output: [{ name: "spy", execute: async ({ output }: { output: string }) => { guardrail(output); return { tripwireTriggered: false }; } }] } } : {}),
  } as Parameters<typeof defineAgent>[0]);
  const result = await testRunner({}).run(agent, "go", { session });
  await session.close();
  faux.unregister();
  return { result, events, calls: faux.state.callCount };
}

const cut = (text: string) => fauxAssistantMessage(text, { stopReason: "length" });
const stop = (text: string) => fauxAssistantMessage(text, { stopReason: "stop" });
const last = (messages: readonly Message[]): string => JSON.stringify(messages.at(-1));

async function testText(): Promise<void> {
  let asked = "";
  const judged: string[] = [];
  const { result } = await run([cut("one, "), cut("two, "), (context) => { asked = last(context.messages); return stop("three."); }], (output) => judged.push(output));
  check("text: the model is asked to go on from where it stopped", asked.includes("output limit"));
  check("text: the output is the whole answer, not its last piece", result.status === "completed" && result.output === "one, two, three.", result.output);
  check("text: output guardrails judge the whole answer", judged.includes("one, two, three."), judged.join("|"));
}

async function testToolCall(): Promise<void> {
  ran.length = 0;
  let seen: readonly Message[] = [];
  const { result, events } = await run([
    fauxAssistantMessage(fauxToolCall("Sleep", { ms: 1 }), { stopReason: "length" }),
    (context) => { seen = context.messages; return stop("done"); },
  ]);
  check("call: a call from a cut-off response is not run", ran.length === 0);
  check("call: the model is told so, and nothing about a crash", last(seen).includes("Not run") && !JSON.stringify(seen).includes("Recovery context"));
  check("call: watchers see it end", events.some(({ event }) => event.type === "tool.result" && event.isError));
  check("call: the run goes on", result.status === "completed" && result.output === "done");
}

async function testGivesUp(): Promise<void> {
  const { result, events, calls } = await run(Array.from({ length: 10 }, (_, i) => cut(`${i}`)));
  check("limit: an answer that never ends is an error, not an answer", result.status === "error" && result.error.message.includes("cut off"));
  check("limit: with what there is of it", result.output === "0123" && calls === 4, `${result.output} ${calls}`);
  check("limit: and the turn is reported as failed", events.some(({ event }) => event.type === "turn.ended" && event.reason === "failed" && event.error?.includes("cut off")));
}

async function testLiveResults(): Promise<void> {
  const { events, result } = await run([
    fauxAssistantMessage([fauxToolCall("Sleep", { ms: 400 }), fauxToolCall("Sleep", { ms: 5 })], { stopReason: "toolUse" }),
    stop("done"),
  ]);
  const results = events.filter(({ event }) => event.type === "tool.result");
  const text = (i: number): string => JSON.stringify(results[i]?.event);
  check("results: a quick call is announced before a slow one it runs beside", text(0).includes("slept 5") && results[1]!.at - results[0]!.at > 200);
  const order = result.messages.filter((m) => m.role === "toolResult").map((m) => JSON.stringify(m.content));
  check("results: history keeps the order the model made the calls in", order[0]!.includes("slept 400") && order[1]!.includes("slept 5\""));
}

await testText();
await testToolCall();
await testGivesUp();
await testLiveResults();
if (failed > 0) {
  console.error(`❌ ${failed} failed`);
  process.exit(1);
}
console.log("✅ OUTPUT LIMIT E2E PASS");
