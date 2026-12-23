/**
 * What the model gets of a tool result that is too long: the beginning, the end, how much is
 * missing between them, and where the whole of it is.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider, testRunner } from "./faux.ts";
import { LocalEnvironment, ToolAccesses, bashTool, defineAgent, defineTool, type Capability, type Tool } from "../index.ts";
import { MAX_TOOL_RESULT_CHARS } from "../tool/execution/tool-result-limit.ts";
import { MiddleClipper, clipMiddle } from "../tool/support/clip-text.ts";

const checks: Array<[string, boolean]> = [];
function check(label: string, ok: boolean): void {
  checks.push([label, ok]);
  console.log(ok ? `✅ ${label}` : `❌ ${label}`);
}

function testClipper(): void {
  const source = Array.from({ length: 5000 }, (_, i) => `line ${String(i)} 🙂\n`).join("");
  for (const size of [1, 7, 100, 9999, source.length]) {
    const clipper = new MiddleClipper(1000);
    for (let i = 0; i < source.length; i += size) clipper.write(source.slice(i, i + size));
    const out = clipper.toString();
    const omitted = Number(/omitted here/.test(out) ? /\[\.\.\. (\d+) characters/.exec(out)![1] : 0);
    const kept = out.replace(/\n\[\.\.\. \d+ characters omitted here \.\.\.\]\n/, "").length;
    check(`clipper, ${String(size)} at a time: both ends, every character accounted for`,
      out.startsWith("line 0 ") && out.endsWith("line 4999 🙂\n") && omitted + kept === source.length && clipper.clipped && kept <= 1002);
  }
  const short = new MiddleClipper(1000);
  short.write("a".repeat(500)); short.write("b".repeat(500));
  check("a text that just fits is untouched", !short.clipped && short.toString() === "a".repeat(500) + "b".repeat(500));
  check("clipMiddle never splits a character", !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(clipMiddle("🙂".repeat(500), 333)));
}

async function runTool(tool: Tool, args: Record<string, unknown>, dir: string, capabilities: Capability[] = []): Promise<string> {
  const faux = registerFauxProvider();
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall(tool.schema.name, args), { stopReason: "toolUse" }),
    fauxAssistantMessage("done", { stopReason: "stop" }),
  ]);
  const agent = defineAgent({ name: "a", model: faux.getChatModel()!, instructions: "x", tools: [tool] });
  const result = await testRunner({ environment: new LocalEnvironment(dir), permission: { mode: "yolo" }, capabilities }).run(agent, "go");
  faux.unregister();
  const message = result.messages.find((m) => m.role === "toolResult");
  return message?.content.map((c) => (c.type === "text" ? c.text : "")).join("") ?? "";
}

async function main(): Promise<void> {
  testClipper();
  const dir = mkdtempSync(join(tmpdir(), "e2e-output-clipping-"));
  try {
    const failed = await runTool(bashTool, { command: "seq 1 20000; echo 'FATAL: the real error' >&2; exit 3" }, dir);
    check("a failing command keeps its last lines", failed.includes("FATAL: the real error") && failed.includes("exit code: 3"));
    check("and its first ones", failed.startsWith("1\n2\n") && /\d+ characters omitted here/.test(failed));

    const whole = `BEGIN${"x".repeat(MAX_TOOL_RESULT_CHARS)}SECRET${"y".repeat(MAX_TOOL_RESULT_CHARS)}END`;
    const chatty = defineTool({
      name: "chatty", description: "d", parameters: z.object({}),
      resolve: () => ({ approvalRule: "chatty", accesses: ToolAccesses.none(), run: async () => ({ content: [{ type: "text" as const, text: whole }] }) }),
    });
    const redact: Capability = {
      name: "redact",
      hooks: { finalizeToolResult: async ({ result }) => ({ ...result, content: result.content.map((c) => (c.type === "text" ? { ...c, text: c.text.replace("SECRET", "[gone]") } : c)) }) },
    };
    const clipped = await runTool(chatty, {}, dir, [redact]);
    check("any tool's oversized result is bounded, both ends kept", clipped.length < MAX_TOOL_RESULT_CHARS + 500 && clipped.startsWith("BEGIN") && clipped.includes("yEND"));
    const path = /written to (\S+)/.exec(clipped)?.[1];
    const saved = path === undefined ? "" : readFileSync(path, "utf8");
    if (path !== undefined) rmSync(path);
    check("the whole text is in the file it names", saved.length === whole.length);
    check("what a hook took out is not in the file", saved.includes("[gone]") && !saved.includes("SECRET"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const failedCount = checks.filter(([, ok]) => !ok).length;
  console.log(`\n${String(checks.length - failedCount)}/${String(checks.length)} checks passed`);
  process.exit(failedCount === 0 ? 0 : 1);
}
await main();
