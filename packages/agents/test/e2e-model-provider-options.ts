/** Session config → default agent → pi → SDK request. Only the HTTP transport is stubbed. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarness, createModelManager, loadHarnessConfig, parseSessionConfig, type ModelSettings } from "../src/index.ts";

const settings: ModelSettings = {
  reasoning: "low",
  temperature: 0.25,
  samplingParams: { top_p: 0.8 },
  providerOptions: {
    "openai-responses": { serviceTier: "priority", reasoningSummary: "detailed" },
    "openai-completions": { temperature: 0, reasoningEffort: "medium" },
  },
};
const sent: { headers: Headers; body: Record<string, unknown> }[] = [];
const observed: number[] = [];
const transport: typeof globalThis.fetch = async (input, init) => {
  const req = new Request(input, init);
  sent.push({ headers: req.headers, body: await req.json() as Record<string, unknown> });
  if (sent.length === 1) {
    return Response.json({ error: { message: "Rate limit exceeded" } }, { status: 429, headers: { "retry-after": "0" } });
  }
  const events = req.url.endsWith("/responses")
    ? [
        { type: "response.output_item.done", output_index: 0,
          item: { type: "message", id: "msg_test", role: "assistant", content: [{ type: "output_text", text: "hello" }] } },
        { type: "response.completed", response: { id: "resp_test", status: "completed" } },
      ]
    : [
        { id: "chat", choices: [{ index: 0, delta: { role: "assistant", content: "hello" }, finish_reason: null }] },
        { id: "chat", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      ];
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } });
};

const manager = createModelManager({ builtins: false });
for (const api of ["openai-responses", "openai-completions"] as const) {
  manager.register({
    id: api === "openai-responses" ? "one" : "two", api, models: ["chat"], reasoning: true,
    apiKey: "test-key", baseUrl: "https://test.invalid/v1",
    connection: { fetch: transport, maxRetries: 1, maxRetryDelayMs: 10, headers: { "x-host": "host" } },
  });
}
const workDir = mkdtempSync(join(tmpdir(), "native-options-"));
try {
  writeFileSync(join(workDir, "config.toml"), `
model = "one/chat"
[modelSettings]
reasoning = "low"
temperature = 0.25
[modelSettings.samplingParams]
top_p = 0.8
[modelSettings.providerOptions.openai-responses]
serviceTier = "priority"
reasoningSummary = "detailed"
[modelSettings.providerOptions.openai-completions]
temperature = 0
reasoningEffort = "medium"
`);
  const config = await loadHarnessConfig({ homeDir: workDir, cwd: workDir });
  assert.deepEqual(config.defaults.modelSettings, settings);
  const harness = createHarness({
    modelManager: manager,
    config: { ...config, workDir },
    extensions: [{
      id: "observe-wire",
      session(api) {
        api.on("provider.headers", ({ headers }) => ({ headers: { ...headers, "x-extension": "hook" } }));
        api.on("provider.payload", ({ payload }) => ({ payload: { ...payload as object, marker: true } }));
        api.on("provider.response", ({ status }) => { observed.push(status); });
      },
    }],
  });
  try {
    const session = await harness.sessions.create();
    session.setThinking("high");
    assert.equal((await session.prompt("hello")).output, "hello");
    assert.equal(sent.length, 2);
    for (const { headers, body } of sent) {
      assert.equal(headers.get("authorization"), "Bearer test-key");
      assert.equal(headers.get("x-host"), "host");
      assert.equal(headers.get("x-extension"), "hook");
      assert.partialDeepStrictEqual(body, {
        service_tier: "priority", reasoning: { effort: "high", summary: "detailed" },
        temperature: 0.25, top_p: 0.8, marker: true,
      });
      assert.equal("providerOptions" in body, false);
    }
    assert.deepEqual(sent[0]!.body, sent[1]!.body);
    assert.equal(observed.at(-1), 200);
    session.setModel("two/chat");
    assert.equal((await session.prompt("again")).output, "hello");
    assert.partialDeepStrictEqual(sent[2]!.body, { temperature: 0, reasoning_effort: "medium", top_p: 0.8 });
    assert.equal("service_tier" in sent[2]!.body, false);
    const custom = await harness.sessions.create({
      config: { modelSettings: { providerOptions: { "openai-responses": { serviceTier: "flex" } } } },
    });
    await custom.close();
    const reopened = await harness.sessions.resume(custom.id);
    assert.equal((await reopened.prompt("saved settings")).output, "hello");
    assert.equal(sent[3]!.body.service_tier, "flex");
    assert.equal("temperature" in sent[3]!.body, false);
  } finally {
    await harness.close();
  }
} finally {
  rmSync(workDir, { recursive: true, force: true });
}

for (const invalid of [
  { serviceTier: "priority" }, { providerOptions: { openai: {} } }, { providerOptions: { "openai-responses": [] } },
  { providerOptions: { "anthropic-messages": { maxTokens: -1 } } },
  ...["apiKey", "headers", "signal", "maxRetries", "sessionId", "deferred", "env", "azureBaseUrl", "bearerToken"].map(
    (key) => ({ providerOptions: { "openai-responses": { [key]: "invalid" } } })),
]) {
  assert.throws(() => parseSessionConfig({ modelSettings: invalid }), /modelSettings/);
}
console.log("ok native model settings — file, HTTP retry, hooks, model switch, cold reopen and validation");
