/**
 * What compaction knows is per agent and per model, and what it asks for when it summarizes.
 */
import { fauxAssistantMessage, fauxToolCall, openTestSession, registerFauxProvider, testRunner, type Context, type FauxResponseStep } from "./faux.ts";
import {
  APIContextOverflowError,
  compactionCapability,
  defineAgent,
  isContextOverflowMessage,
  isContextOverflowResponse,
  MicroCompaction,
  readTool,
  type AssistantMessage,
  type Capability,
  type ChatModel,
  type Message,
} from "../index.ts";
import { ConversationContext } from "../conversation/context.ts";
import { estimateTokens, estimateTokensForMessages } from "../llm/tokens.ts";
import { runFullCompaction } from "../capabilities/compaction/full.ts";
import { CompactionStrategy } from "../capabilities/compaction/strategy.ts";

let failed = 0;
function check(label: string, ok: boolean, detail: unknown = ""): void {
  if (!ok) failed++;
  console.log(ok ? `✅ ${label}` : `❌ ${label} ${String(detail)}`);
}

const SMALL = { summaryOutputReserve: 100, compactBufferTokens: 100, blockBufferTokens: 50 };
const text = (m: Message): string => typeof m.content === "string" ? m.content : m.content.map((p) => typeof p === "string" ? p : p.type === "text" ? p.text : "").join("");
const fail = (errorMessage: string): AssistantMessage => fauxAssistantMessage([], { stopReason: "error", errorMessage });
const say = (body: string): AssistantMessage => fauxAssistantMessage(body, { stopReason: "stop" });

/** `turns` exchanges of about 700 tokens each side, numbered so a request shows what it left out. */
function conversation(address = "main", turns = 12): ConversationContext {
  const context = new ConversationContext({ address });
  for (let i = 0; i < turns; i++) {
    context.appendMessage({ role: "user", content: [{ type: "text", text: `q${i} ${"u".repeat(2000)}` }], timestamp: i }, { kind: "user" });
    context.appendMessage({ ...fauxAssistantMessage(`a${i} ${"a".repeat(2000)}`), timestamp: i });
  }
  return context;
}

function hookContext(context: ConversationContext, model: ChatModel) {
  return { turnId: "t", stepNumber: 1, messages: context.messages, context, model, address: context.address, signal: new AbortController().signal, system: "sys" };
}

const step = (capability: Capability, context: ConversationContext, model: ChatModel) =>
  capability.hooks!.beforeStep!(hookContext(context, model));

function scripted(answer: (context: Context, call: number) => AssistantMessage, models?: { id: string; contextWindow: number; maxTokens: number }[]) {
  const faux = registerFauxProvider(models ? { models } : undefined);
  const requests: { readonly head: Message | undefined; readonly messages: Message[] }[] = [];
  const respond: FauxResponseStep = (context) => {
    // pi hands a provider the system prompt and tools as a leading system message.
    const [head, ...messages] = structuredClone(context.messages);
    requests.push(head?.role === "system" ? { head, messages } : { head: undefined, messages: structuredClone(context.messages) });
    return answer(context, requests.length);
  };
  faux.setResponses(Array.from({ length: 200 }, () => respond));
  return { faux, requests };
}

function testClassification(): void {
  const rejected = [
    "prompt is too long: 213462 tokens > 200000 maximum",
    '413 {"error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}',
    "Your input exceeds the context window of this model",
    "Input is too long for requested model.",
    "This model's maximum prompt length is 131072 but the request contains 537812 tokens",
    "Please reduce the length of the messages or completion",
    "the request exceeds the available context size, try increasing it",
    "prompt token count of 130000 exceeds the limit of 128000",
    '{"code":"1261","message":"Prompt too long"}',
    "Range of input length should be [1, 129024]",
    "input length and `max_tokens` exceed context limit: 188240 + 21333 > 200000",
  ];
  const missed = rejected.filter((message) => !isContextOverflowMessage(message));
  check("overflow: every provider's wording is recognised", missed.length === 0, missed.join(" | "));
  check("overflow: throttling is not mistaken for it", !isContextOverflowMessage("Throttling error: Too many tokens, please wait before trying again."));
  const usage = (input: number, output: number) => ({ ...say("x").usage, input, output });
  const cut = { ...say(""), stopReason: "length" as const, usage: usage(1000, 0) };
  check("overflow: input cut to fit, leaving no room to answer, counts", isContextOverflowResponse(cut, 1000));
  check("overflow: an ordinary length stop does not", !isContextOverflowResponse({ ...cut, usage: usage(500, 500) }, 1000));
  check("overflow: a complete answer is never thrown away", !isContextOverflowResponse({ ...say("done"), usage: usage(2000, 5) }, 1000));
}

function testEstimate(): void {
  check("estimate: Chinese is counted near one token a character", estimateTokens("上".repeat(1000)) >= 1000 && estimateTokens("上".repeat(1000)) < 1200);
  check("estimate: English prose stays near three characters a token", estimateTokens("hello world ".repeat(100)) < 500);
  const image: Message = { role: "user", content: [{ type: "image", data: "A".repeat(1_000_000), mimeType: "image/png" }], timestamp: 0 };
  const tokens = estimateTokensForMessages([image]);
  check("estimate: an image costs what its pixels cost, not its bytes", tokens > 1000 && tokens < 3000, tokens);
}

async function testFramesAreSeparate(): Promise<void> {
  let broken = true;
  const { faux, requests } = scripted(() => broken ? fail("401 invalid api key") : say("SUMMARY"));
  const model = faux.getChatModel();
  const capability = compactionCapability({ maxContextTokens: 6000, config: SMALL });
  const sub = conversation("main/worker");
  const perAttempt: number[] = [];
  for (let i = 0; i < 4; i++) {
    const before = requests.length;
    await step(capability, sub, model);
    perAttempt.push(requests.length - before);
  }
  // The fake provider fails after an HTTP 200, so each attempt includes the three retries a broken
  // response gets. A rejected key is not retried at all; see "a rejected key" in e2e-llm-retry.ts.
  check("failure: a broken provider is not asked again with fewer messages", new Set(requests.map((r) => r.messages.length)).size === 1);
  check("failure: three failures stop automatic compaction", perAttempt[3] === 0, perAttempt.join());
  broken = false;
  const main = conversation("main");
  await step(capability, main, model);
  check("frames: a subagent's failures do not disable compaction for the root agent", main.messages.length < 24);
  faux.unregister();
}

async function testModelSwitch(): Promise<void> {
  const { faux, requests } = scripted(() => say("SUMMARY"), [
    { id: "large", contextWindow: 1_000_000, maxTokens: 500 },
    { id: "small", contextWindow: 9_000, maxTokens: 500 },
  ]);
  const capability = compactionCapability({ config: SMALL });
  const context = conversation();
  await step(capability, context, faux.getChatModel("large")!);
  check("window: the model's own window decides when nothing is configured", requests.length === 0);
  await step(capability, context, faux.getChatModel("small")!);
  check("window: switching to a smaller model compacts before it is asked", requests.length === 1 && context.messages.length < 24);
  faux.unregister();
}

async function testObservedWindow(): Promise<void> {
  const { faux, requests } = scripted(() => say("SUMMARY"), [{ id: "m", contextWindow: 1_000_000, maxTokens: 500 }]);
  const model = faux.getChatModel()!;
  const recover = (capability: Capability, message: string) => {
    const context = conversation();
    return capability.hooks!.recoverStepError!({ ...hookContext(context, model), error: new APIContextOverflowError(0, message, null), attempt: 1 });
  };
  const learned = compactionCapability({ config: SMALL });
  await recover(learned, "prompt is too long: 20000 tokens > 16000 maximum");
  let before = requests.length;
  await step(learned, conversation(), model);
  check("window: a rejected size is remembered, so the next compaction comes first", requests.length - before === 1);

  const bytes = compactionCapability({ config: SMALL });
  await recover(bytes, '413 {"error":{"type":"request_too_large"}}');
  before = requests.length;
  await step(bytes, conversation(), model);
  check("window: a limit on bytes teaches nothing about tokens", requests.length === before);
  faux.unregister();
}

const compactOnce = (context: ConversationContext, model: ChatModel, window: number) => runFullCompaction({
  messages: context.messages, context, model, system: "sys", signal: new AbortController().signal, sessionId: "s", address: context.address,
  strategy: new CompactionStrategy(() => window, () => 0, { maxRecentMessages: 4, maxRecentSizeRatio: 0.2, minOverflowReductionRatio: 0.05, ...SMALL }),
});

async function testNarrowing(): Promise<void> {
  // The provider takes about 5k tokens; the history is about 17k.
  const limit = 5_000;
  const { faux, requests } = scripted((context) =>
    estimateTokensForMessages(context.messages) > limit ? fail("prompt is too long: 17000 tokens > 5000 maximum") : say("SUMMARY"));
  const context = conversation();
  const count = await compactOnce(context, faux.getChatModel(), 8_000);
  const last = requests.at(-1)!;
  check("too large for any request: the oldest messages are left out and compaction succeeds", count > 0 && text(context.messages[0]!).includes("SUMMARY"));
  check("too large: the model is told what it did not see", text(last.messages[0]!).includes("were left out"));
  check("too large: what is left out is the oldest part", !last.messages.some((m) => text(m).startsWith("q0 ")) && last.messages.some((m) => text(m).startsWith("a9 ")));
  check("too large: a hopeless size is not retried with a slightly shorter tail", requests.length <= 4, requests.length);

  // Compacting again starts from the earlier summary, which must survive any omission.
  for (const message of conversation("main", 12).messages) context.appendMessage(message, message.role === "user" ? { kind: "user" } : undefined);
  requests.length = 0;
  await compactOnce(context, faux.getChatModel(), 8_000);
  const again = requests.at(-1)!;
  check("again: the earlier summary is kept in front", text(again.messages[0]!).includes("<context-summary>") && text(again.messages[1]!).includes("were left out"));
  check("again: the model is asked to update it", text(again.messages.at(-1)!).includes("updated version of that briefing"));
  faux.unregister();
}

async function testOtherAnswers(): Promise<void> {
  const { faux, requests } = scripted((_context, call) => call === 1 ? fauxAssistantMessage(fauxToolCall("Read", { path: "x" }), { stopReason: "toolUse" }) : say("SUMMARY"));
  const context = conversation();
  await compactOnce(context, faux.getChatModel(), 50_000);
  check("a tool call instead of a summary: asked again about the same messages", requests.length === 2 && requests[0]!.messages.length === requests[1]!.messages.length && text(context.messages[0]!).includes("SUMMARY"));
  faux.unregister();

  const cut = scripted((_context, call) => call < 3 ? fauxAssistantMessage("half", { stopReason: "length" }) : say("SUMMARY"));
  await compactOnce(conversation(), cut.faux.getChatModel(), 50_000);
  const sizes = cut.requests.map((r) => r.messages.length);
  check("a summary cut short: asked again about fewer messages, none of them dropped", sizes[1]! < sizes[0]! && sizes[2]! < sizes[1]! && cut.requests.every((r) => text(r.messages[0]!).startsWith("q0 ")), sizes.join());
  cut.faux.unregister();
}

/** Through a session: the summary request must repeat what the step before it sent. */
async function testSharedPrefix(): Promise<void> {
  const { faux, requests } = scripted((_context, call) => say(call === 3 ? "SUMMARY" : `answer ${call}`));
  const agent = defineAgent({ name: "a", model: faux.getChatModel(), instructions: "Be brief.", tools: [readTool] });
  const session = await openTestSession({ capabilities: [compactionCapability()], permission: { mode: "yolo" } });
  const runner = testRunner({});
  await runner.run(agent, "one", { session });
  await runner.run(agent, "two", { session });
  session.compaction.request();
  await runner.run(agent, "three", { session });
  const [, before, summary] = requests;
  const head = JSON.stringify(summary!.head);
  check("prefix: the summary request repeats the system prompt and the tools", head === JSON.stringify(before!.head) && head.includes("Be brief.") && head.includes("Read"), head);
  const shared = Math.min(before!.messages.length, summary!.messages.length - 1);
  check("prefix: and the messages the step before it sent", shared > 0 && JSON.stringify(before!.messages.slice(0, shared)) === JSON.stringify(summary!.messages.slice(0, shared)));
  await session.close();
  faux.unregister();
}

function testMicroIsStateless(): void {
  const results = (n: number): Message[] => Array.from({ length: n }, (_, i) => ({
    role: "toolResult", toolCallId: `c${i}`, toolName: "Read", content: [{ type: "text", text: "x".repeat(4000) }], isError: false, timestamp: 0,
  }));
  const micro = new MicroCompaction({ minContextUsageRatio: 0 });
  const cold = Date.now() - 2 * 3_600_000;
  micro.detectAndApply(results(100), cold, 200_000);
  check("micro: a long history does not decide what is old in a shorter one", micro.detectAndApply(results(30), cold, 200_000) === 10);
}

async function testMicroAcrossRuns(): Promise<void> {
  const { faux } = scripted(() => say("x"));
  const capability = compactionCapability({ maxContextTokens: 100_000, micro: { minContextUsageRatio: 0, keepRecentMessages: 1 } });
  const context = new ConversationContext({ address: "main" });
  const add = (id: string, timestamp: number): void => {
    context.appendMessage({ ...fauxAssistantMessage(fauxToolCall("Read", {}, { id })), timestamp });
    context.appendMessage({ role: "toolResult", toolCallId: id, toolName: "Read", content: [{ type: "text", text: "x".repeat(4000) }], isError: false, timestamp });
  };
  add("c1", Date.now() - 2 * 3_600_000);
  add("c2", Date.now() - 2 * 3_600_000);
  await step(capability, context, faux.getChatModel());
  check("micro: a conversation picked up after the cache expired is trimmed", text(context.messages[1]!).includes("cleared") && !text(context.messages[3]!).includes("cleared"));
  faux.unregister();
}

testClassification();
testEstimate();
testMicroIsStateless();
await Promise.all([testMicroAcrossRuns(), testFramesAreSeparate(), testModelSwitch(), testObservedWindow(), testNarrowing(), testOtherAnswers(), testSharedPrefix()]);
if (failed > 0) {
  console.error(`❌ ${failed} failed`);
  process.exit(1);
}
console.log("✅ COMPACTION FRAMES E2E PASS");
