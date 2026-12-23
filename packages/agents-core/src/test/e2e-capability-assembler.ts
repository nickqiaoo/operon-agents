import assert from "node:assert/strict";
import { NullEnvironment, type Tool } from "../index.ts";
import { assembleCapabilities, type AssembleCapabilitiesOptions } from "../internal.ts";
import type { Capability, RunContext } from "../capabilities/capability.ts";
import { testRunContext } from "./faux.ts";

const checks: Array<[string, boolean]> = [];
function check(label: string, ok: boolean): void {
  checks.push([label, ok]);
  console.log(ok ? `✅ ${label}` : `❌ ${label}`);
}

function baseCtx(): RunContext {
  return testRunContext({ environment: new NullEnvironment() });
}

function fakeTool(name: string): Tool {
  return {
    schema: { name, description: name, parameters: {} },
    resolve: () => ({ approvalRule: name, run: async () => ({ content: [{ type: "text", text: "ok" }] }) }),
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function assemble(caps: Capability[], options?: AssembleCapabilitiesOptions) {
  return assembleCapabilities(caps, baseCtx(), options);
}

async function main(): Promise<void> {
  const order: string[] = [];
  await assert.rejects(assemble([
    { name: "first", stop: () => void order.push("first") },
    { name: "broken", start() { throw new Error("boom"); }, stop: () => void order.push("broken") },
    { name: "last", start: () => void order.push("unexpected") },
  ]), /boom/);
  assert.deepEqual(order, ["broken", "first"]);
  await assert.rejects(assemble([{ name: "dup" }, { name: "dup" }]), /duplicate capability/);

  // ── stop() fault isolation + timeout, reverse order ──
  {
    const order: string[] = [];
    const a: Capability = {
      name: "a",
      stop: () => {
        order.push("a");
      },
    };
    const b: Capability = {
      name: "b",
      stop: () => {
        throw new Error("stop boom");
      },
    };
    const c: Capability = { name: "c", stop: () => new Promise(() => {}) };
    const assembled = await assemble([a, b, c], { stopTimeoutMs: 30 });
    await assembled.stop();
    check("stop(): non-throwing capabilities still run despite a throwing sibling", order.includes("a"));
    check("stop(): throwing capability produces a stop-phase diagnostic", assembled.diagnostics.some((d) => d.capability === "b" && d.phase === "stop"));
    check("stop(): hung capability times out and produces a diagnostic instead of hanging stop()", assembled.diagnostics.some((d) => d.capability === "c" && d.phase === "stop" && /timed out/.test(d.message)));
  }

  // ── start()/stop() cancellation: the timeout ABORTS the straggler, not just races it ──
  {
    let startAborted = false;
    let stopAborted = false;
    const slowStart: Capability = {
      name: "slow-start",
      start: (_ctx, signal) =>
        new Promise<void>((_, reject) => {
          signal?.addEventListener("abort", () => {
            startAborted = true;
            reject(signal.reason as Error);
          });
        }),
    };
    const slowStop: Capability = {
      name: "slow-stop",
      stop: (signal) =>
        new Promise<void>((_, reject) => {
          signal?.addEventListener("abort", () => {
            stopAborted = true;
            reject(signal.reason as Error);
          });
        }),
    };
    await assert.rejects(assemble([slowStop, slowStart], { startTimeoutMs: 30, stopTimeoutMs: 30 }), /timed out/);
    // Give the abort listeners a tick to run (the race resolves before the reject lands).
    await delay(10);
    check("start() timeout aborts the straggling start (signal fired)", startAborted);
    check("stop() timeout aborts the straggling stop (signal fired)", stopAborted);
  }

  const assembled = await assemble([{
    name: "internal", tools: [fakeTool("Internal")],
    toolProviders: [{ id: "broken", listTools() { throw new Error("provider failed"); } }],
    toolFilters: [() => { throw new Error("filter failed"); }],
    hooks: { beforeStep: async () => { throw new Error("step failed"); } },
  }]);
  await assert.rejects(assembled.listTools(), /provider failed/);
  assert.throws(() => assembled.applyToolFilters([], { isRootAgent: true }), /filter failed/);
  await assert.rejects(async () => assembled.loopHookParts[0]!.beforeStep!({} as never), /step failed/);
  await assembled.stop();

  const failed = checks.filter(([, passed]) => !passed);
  console.log(`\n${String(checks.length - failed.length)}/${String(checks.length)} checks passed`);
  if (failed.length > 0) {
    console.log("❌ FAILED:", failed.map(([label]) => label).join(", "));
    process.exit(1);
  }
  console.log("✅ E2E PASS — capability assembler fault isolation + timeouts");
}

main().catch((error) => {
  console.error("❌ E2E ERROR:", error);
  process.exit(1);
});
