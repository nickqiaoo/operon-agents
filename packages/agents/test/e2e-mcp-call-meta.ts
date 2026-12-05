/**
 * `defaultCapabilities({ mcpCallMeta })`: every MCP tool call a session makes carries the host's
 * `_meta`, including calls over a connection the session borrows from a directory pool. Two
 * sessions in one directory share one connection and still say who is calling.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "./faux.ts";
import { createHarness, type McpServerConfig } from "../src/index.ts";
import { defaultCapabilities, WorkspaceMcpPool } from "../src/advanced.ts";

const checks: Array<[string, boolean]> = [];
function check(label: string, ok: boolean): void {
  checks.push([label, ok]);
  console.log(ok ? `✅ ${label}` : `❌ ${label}`);
}

let connects = 0;
const calls: unknown[] = [];
const transportFactory = (name: string) => ({
  name,
  async connect() { connects += 1; },
  async close() {},
  async listTools() { return [{ name: "who", description: "who", inputSchema: { type: "object", properties: {} } }]; },
  async callTool(_tool: string, _args: Record<string, unknown> | null, options?: { meta?: Record<string, unknown> | null }) {
    calls.push(options?.meta);
    return { content: [{ type: "text" as const, text: "ok" }] };
  },
});

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "mcp-call-meta-"));
  try {
    const faux = registerFauxProvider();
    const pool = new WorkspaceMcpPool({ transportFactory, idleMs: 0 });
    const servers: Record<string, McpServerConfig> = { ws: { transport: "http", url: "http://ws.example" } };
    const harness = createHarness({
      ...faux.harnessModel(),
      infrastructure: () => ({ close: () => pool.close() }),
      sessionCapabilities: (ctx) =>
        defaultCapabilities({
          session: ctx,
          workspaceMcp: { pool, workDir: ctx.workDir, servers },
          mcpCallMeta: { "host/session": ctx.sessionId },
        }),
      config: { workDir: dir, defaults: { ...faux.harnessModel().config.defaults, permission: { mode: "yolo" } } },
    });

    const callOnce = () =>
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("mcp__ws__who", {}), { stopReason: "toolUse" }),
        fauxAssistantMessage("done", { stopReason: "stop" }),
      ]);
    const a = await harness.createSession({ workDir: dir });
    const b = await harness.createSession({ workDir: dir });
    callOnce();
    await a.prompt("call it");
    callOnce();
    await b.prompt("call it");

    check("pool: both sessions borrow one connection", connects === 1);
    check("callMeta: each call carries its own session's meta", isDeepStrictEqual(calls, [{ "host/session": a.id }, { "host/session": b.id }]));

    await a.close();
    await b.close();
    await harness.close();
    faux.unregister();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const passed = checks.filter(([, ok]) => ok).length;
  console.log(`\n${passed}/${checks.length} checks passed`);
  if (passed !== checks.length) process.exit(1);
}

main().catch((error) => {
  console.error("❌ MCP CALL META E2E ERROR:", error);
  process.exit(1);
});
