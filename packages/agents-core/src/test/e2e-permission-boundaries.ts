import { prepareToolCatalog } from "../tool/search/catalog.ts";
import { ConversationContext, summaryMessage } from "../index.ts";
import type { Tool } from "../tool/types.ts";
import assert from "node:assert/strict";
import { z } from "zod";
import { fauxAssistantMessage, fauxToolCall, openTestSession, registerFauxProvider, testRunner, createAssistantMessageEventStream } from "./faux.ts";
import {
  INTERRUPTION_STATE_KEY, parseInterruptionState, AgentFrameworkConfigSchema, parseSessionConfig, SessionPolicySchema, toCoreOptions,
  PermissionManager, defineAgent, defineTool, emptyUsage, LlmAutoApprover, MemoryStore,
  type AutoApprovalReport, type ChatModel, type Message, type PromptOrigin, type ResolvedToolExecutionHookContext,
} from "../index.ts";
import { buildTranscriptText } from "../permission/auto-approver/transcript.ts";

const rule = { pattern: "Submit", decision: "deny", scope: "user", environment: "remote" } as const;
const config = { permission: { rules: [rule] } };
assert.deepEqual(parseSessionConfig(config).permission?.rules, [rule]);
assert.deepEqual(SessionPolicySchema.parse(config).permission?.rules, [rule]);
assert.deepEqual(toCoreOptions(AgentFrameworkConfigSchema.parse(config)).permission.rules, [rule]);
for (const invalid of [{ pattern: " " }, { pattern: "Submit(" }, { environment: "Bad name" }, { enviroment: "typo" }]) {
  const bad = { permission: { rules: [{ ...rule, ...invalid }] } };
  for (const parse of [parseSessionConfig, SessionPolicySchema.parse, AgentFrameworkConfigSchema.parse]) assert.throws(() => parse(bad));
}
const context = {
  toolCall: fauxToolCall("Submit", {}, { id: "origin" }),
  signal: new AbortController().signal, plan: { approvalRule: "Submit" },
} as ResolvedToolExecutionHookContext;
const host = new PermissionManager({ mode: "yolo", hostRules: [rule] });
assert.equal(await host.authorize(context), undefined);
assert.equal((await host.authorize({ ...context, environment: { root: false, name: "remote" } as never }))?.block, true);
const ask = { ...rule, environment: undefined, decision: "ask" } as const;
for (const mode of ["yolo", "manual", "auto", "workspace"] as const) {
  let reviews = 0;
  const manager = new PermissionManager({
    mode, rules: [{ ...ask, decision: "allow" }], hostRules: [ask],
    autoApprover: { classify: async () => { reviews++; return { decision: "allow" }; } },
  });
  manager.applyApproval("Submit", { decision: "approved", scope: "session" });
  assert.equal((await manager.authorize(context))?.interrupt?.policyName, "host-ask");
  assert.equal(reviews, 0);
}
const denied = new PermissionManager({ hostRules: [ask], rules: [{ ...ask, decision: "deny" }] });
assert.equal((await denied.authorize(context))?.block, true);
const inline = new PermissionManager({ hostRules: [ask], responder: { requestApproval: async () => ({ decision: "approved", scope: "session" }) } });
assert.equal(await inline.authorize(context), undefined);
assert.deepEqual(inline.sessionGrants, []);

{
  const name = "mcp__example__read_color";
  const history = new ConversationContext();
  const schema = { name, description: "color", parameters: { type: "object" }, executionVersion: "a" };
  const tool: Tool = { schema, resolve() { throw Error("unexpected execution"); } };
  const snapshot = { tools: [tool], deferredToolNames: new Set([name]) };
  const load = (definition: Tool["schema"]) => history.appendMessage(summaryMessage("loaded"), {
    kind: "compaction_summary", loadedTools: [{ sourceName: name, schema: definition }],
  });
  load({ ...schema });
  const call = () => {
    const active = prepareToolCatalog(history, snapshot).tools.find(t => t.schema.name.startsWith(name))!;
    return { ...context, tool: active, toolCall: { ...context.toolCall, name: active.schema.name }, plan: { ...context.plan, approvalRule: name } };
  };
  let prompts = 0;
  const permissions = new PermissionManager({ mode: "manual", responder: {
    requestApproval: async () => { prompts++; return { decision: "approved", scope: "session" }; },
  } });
  await permissions.authorize(call());
  schema.executionVersion = "b";
  const updated = [...prepareToolCatalog(history, snapshot).catalog.values()][0]!;
  assert.match(updated.name, /__v_/);
  load(updated);
  const alias = call();
  const required = { ...ask, pattern: name };
  assert.deepEqual(new PermissionManager({ hostRules: [required] }).hostConstraint(alias), required);
  assert.equal((await new PermissionManager({ mode: "yolo", rules: [{ ...required, decision: "deny" }] }).authorize(alias))?.block, true);
  await permissions.authorize(alias);
  await permissions.authorize(alias);
  assert.equal(prompts, 2);
}
const origins: Array<PromptOrigin | undefined> = [
  { kind: "user" }, { kind: "user_follow_up" }, { kind: "compaction_summary" },
  { kind: "external", source: "peer" }, { kind: "injection", variant: "rules" }, { kind: "extension", extensionId: "cron" },
  { kind: "tool_catalog_delta", added: [], removed: [] }, { kind: "background_task", taskId: "task" },
  { kind: "handoff_seed", handoffId: "a", fromAddress: "other" }, undefined,
];
const messages: Message[] = origins.map((origin, timestamp) => ({
  role: "user", content: [{ type: "text", text: origin?.kind ?? "unknown" }], timestamp,
}));
const transcript = buildTranscriptText(messages, new Map(), undefined, undefined, (message) => origins[message.timestamp]);
assert.deepEqual(transcript.trim().split("\n").map((entry) => JSON.parse(entry)), [
  { user: "user" }, { user: "user_follow_up" }, { constraint: "compaction_summary" },
]);

// Real interrupt, cold reopen and continuation. Stage one usage arrives only in the
// stream trailer and stage two needs a second attempt. The judge must never rerun.
const provider = registerFauxProvider();
const reports: AutoApprovalReport[] = [];
const store = new MemoryStore();
let attempts = 0;
const response = (text: string) => {
  attempts++;
  const usage = emptyUsage();
  usage.totalTokens = usage.input = attempts;
  usage.cost.total = usage.cost.input = attempts / 100;
  return { ...fauxAssistantMessage(text, { responseId: "resp-" + attempts }), usage };
};
const reviewer: ChatModel = Object.create(provider.getChatModel(), { id: { value: "reviewer" } });
reviewer.stream = () => {
  const stream = createAssistantMessageEventStream();
  const delta = "<block>yes</block>";
  stream.push({ type: "text_delta", delta, contentIndex: 0, partial: fauxAssistantMessage(delta) });
  stream.end(response(delta));
  return stream;
};
reviewer.complete = async (request, call) => {
  assert.match(JSON.stringify(request.messages), /real prompt/);
  call?.onHttpExchange?.({ headers: { "x-request-id": "req-" + (attempts + 1) } });
  return response("unreadable");
};
const autoApprover = new LlmAutoApprover({ model: reviewer, onOutcome: (report) => reports.push(report) });
const permission = { mode: "auto" as const, autoApprover };
const tool = defineTool({ name: "Submit", description: "Submit.", parameters: z.object({}), execute: () => "sent" });
const agent = defineAgent({ name: "submitter", instructions: "submit", model: provider.getChatModel(), tools: [tool] });
const runner = testRunner({});
provider.setResponses([fauxAssistantMessage(fauxToolCall("Submit", {}), { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
const first = await openTestSession({ store, permission });
const paused = await runner.run(agent, "real prompt", { session: first });
assert.equal(paused.status, "interrupted");
assert.equal(reports[0]?.outcome, "parse_failure");
assert.match(reports[0]?.reason ?? "", /unparseable/);
assert.equal(reports[0]?.usage?.totalTokens, 6);
assert.equal(reports[0]?.requestId, "req-3");
assert.equal(reports[0]?.responseId, "resp-3");
assert.equal(reports[0]?.model, "reviewer");
assert.equal(first.usage?.totalTokens, paused.usage.totalTokens);
await first.close();
const second = await openTestSession({ store, permission });
const result = await runner.resume(agent, {
  interruption: parseInterruptionState(await store.getState(INTERRUPTION_STATE_KEY)),
  answers: { [paused.interruptions![0]!.approvalId]: { kind: "approval", decision: "approved" } },
}, { session: second });
assert.equal(result.status, "completed");
assert.equal(attempts, 3);
assert.equal(result.executionUsage?.modelCalls, 5);
assert.equal(result.executionUsage?.reviewCalls, 3);
assert.equal(result.executionUsage?.reviewUsage?.totalTokens, 6);
assert.equal(result.executionUsage?.reviewUsage?.cost.total, 0.06);
assert.equal(second.usage?.totalTokens, result.usage.totalTokens);
const stages: string[] = [];
let total = 0;
for await (const entry of store.readRecords()) {
  if (entry.type !== "usage.record") continue;
  total += entry.usage.totalTokens;
  if (entry.source === "review") stages.push(entry.stage!);
}
assert.equal(total, result.usage.totalTokens);
assert.deepEqual(stages, ["fast", "thinking", "thinking"]);
await second.close();
provider.unregister();
console.log("Permission schema, host policy, provenance and resumed classifier billing passed");
