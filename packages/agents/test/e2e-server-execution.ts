import assert from "node:assert/strict";
import { askUserQuestionTool, bashTool, NullEnvironment } from "operon-agents-core";
import { createServerHarness, type ExtensionActions } from "../src/index.ts";
import { registerFauxProvider, fauxAssistantMessage, fauxToolCall, offeredTools } from "./faux.ts";

const faux = registerFauxProvider();
const config = { defaults: { ...faux.harnessModel().config.defaults, permission: { mode: "yolo" as const } } };
await assert.rejects(createServerHarness({ localTasks: { maxRunningTasks: Infinity } }), /positive integer/);
for (const local of [false, true]) {
  const harness = await createServerHarness({
    ...faux.harnessModel(), config,
    ...(local ? { localTasks: { maxRunningTasks: 2 } } : {}),
  });
  try {
    const environment = new NullEnvironment();
    let executions = 0;
    Object.assign(environment.commands, { async start() { executions++; throw new Error("must not start"); } });
    const s = await harness.sessions.asUser("alice").create({ bindings: { environment, tools: [bashTool, askUserQuestionTool] } });
    const inspect = (context: Parameters<typeof offeredTools>[0]) => {
      const tools = offeredTools(context);
      for (const name of ["Agent", "Monitor", "Workflow"]) assert.equal(tools.some(t => t.name === name), local, name);
      for (const [name, flag] of [["Bash", "run_in_background"], ["AskUserQuestion", "background"]] as const) {
        const tool = tools.find(t => t.name === name);
        assert(tool);
        assert.equal(JSON.stringify(tool.parameters).includes('"' + flag + '"'), local);
      }
      return local ? fauxAssistantMessage("ready", { stopReason: "stop" })
        : fauxAssistantMessage(fauxToolCall("Bash", { command: "should never start", run_in_background: true }), { stopReason: "toolUse" });
    };
    faux.setResponses([inspect, fauxAssistantMessage("ready", { stopReason: "stop" })]);
    const result = await s.prompt("test");
    assert.equal(result.output, "ready");
    assert.equal(executions, 0);
    if (!local) assert(result.messages.some(m => m.role === "toolResult" && m.isError));
  } finally {
    await harness.close();
  }
}
const actions = new Map<string, ExtensionActions>();
const scoped = await createServerHarness({
  ...faux.harnessModel(),
  extensions: [{ id: "business", session(api) { actions.set(api.sessionId, api.actions); } }],
});
try {
  const a = await scoped.sessions.asUser("alice").create();
  const b = await scoped.sessions.asUser("bob").create();
  const api = actions.get(a.id)!;
  assert.deepEqual((await api.listSessions()).map(row => row.id), [a.id]);
  await assert.rejects(api.resumeSession(b.id));
  await b.close();
  await assert.rejects(api.resumeSession(b.id));
  assert.equal((await api.resumeSession(a.id)).id, a.id);
} finally { await scoped.close(); }
faux.unregister();
console.log("PASS server tools honor execution policy in schemas and on stale invocations");

