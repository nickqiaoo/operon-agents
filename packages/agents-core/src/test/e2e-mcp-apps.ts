// McpAppsHost: the host side of MCP Apps — catalog, UI resources, and how sessions share or
// split connections (`operon/sessionScoped`), plus both kinds of forms.
import { fileURLToPath } from "node:url";
import type { McpServerConfig } from "../config/schema.ts";
import { McpAppsError, McpAppsHost, type McpAppSession, type McpAppServer } from "../mcp-apps/index.ts";

let failed = 0;
function check(label: string, ok: boolean, detail?: unknown): void {
  if (!ok) failed++;
  console.log(ok ? `✅ ${label}` : `❌ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`);
}

const FIXTURE = fileURLToPath(new URL("./fixtures/mcp-app-server.ts", import.meta.url));
function fixture(key: string, env: Record<string, string> = {}): McpAppServer {
  const config = {
    transport: "stdio",
    command: process.execPath,
    args: ["--experimental-strip-types", "--no-warnings", FIXTURE],
    env,
  } as McpServerConfig;
  return { key, config };
}

interface Report {
  pid?: number;
  meta?: Record<string, unknown> | null;
  answer?: unknown;
  state?: string;
}
function parse(result: { content: unknown[] }): Report {
  const first = result.content[0] as { text?: string } | undefined;
  return JSON.parse(first?.text ?? "{}") as Report;
}

const asked: Array<{ session: McpAppSession; message: unknown }> = [];
const host = new McpAppsHost({
  idleMs: 200,
  elicit: async (session, params) => {
    asked.push({ session, message: params.message });
    return { action: "accept", content: { x: `from ${session}` } };
  },
});

try {
  // ── Catalog ──
  const plain = fixture("plain");
  const catalog = await host.catalog(plain);
  check("catalog: an App with a ui:// view", catalog.isApp && catalog.uris.includes("ui://fixture/view.html"));
  check("catalog: thread entrypoint", catalog.entrypoints.some((e) => e.type === "thread" && e.tool === "show"));
  check(
    "catalog: display modes from the listing",
    catalog.displayModes["ui://fixture/view.html"]?.availableDisplayModes.join() === "inline,fullscreen",
  );
  check("catalog: not session-scoped", catalog.sessionScoped === false);
  check("isApp known after the catalog", host.isApp(plain) === true);

  // ── A server that does not declare sessionScoped: one private connection per session ──
  const [a, b, none] = await Promise.all([
    host.callTool(plain, "whoami", {}, { session: 1 }),
    host.callTool(plain, "whoami", {}, { session: 2 }),
    host.callTool(plain, "whoami", {}),
  ]);
  const pids = new Set([parse(a).pid, parse(b).pid, parse(none).pid]);
  check("private: each session and the session-less call get their own process", pids.size === 3, [...pids]);
  check("private: the call names its session", parse(a).meta?.["operon/sessionId"] === 1, parse(a).meta);
  check("private: a session-less call names none", parse(none).meta === null, parse(none).meta);

  // ── sessionScoped: every session on one connection, each call named ──
  const scoped = fixture("scoped", { SESSION_SCOPED: "1" });
  check("catalog: session-scoped declared", (await host.catalog(scoped)).sessionScoped === true);
  const [s1, s2, s0] = await Promise.all([
    host.callTool(scoped, "whoami", {}, { session: 1 }),
    host.callTool(scoped, "whoami", {}, { session: "two" }),
    host.callTool(scoped, "whoami", {}),
  ]);
  check("shared: one process for every session", new Set([parse(s1).pid, parse(s2).pid, parse(s0).pid]).size === 1);
  check(
    "shared: each call names its own session",
    parse(s1).meta?.["operon/sessionId"] === 1 && parse(s2).meta?.["operon/sessionId"] === "two",
    [parse(s1).meta, parse(s2).meta],
  );

  // ── Visibility ──
  const hidden = await host.callTool(plain, "app_only", {});
  check("visibility: an app-only tool is an error result for the model", hidden.isError === true);
  const fromApp = await host.callTool(plain, "app_only", {}, { audience: "app", session: 1 });
  check("visibility: the App can call it", fromApp.isError !== true);

  // ── Forms ──
  const answered = parse(await host.callTool(scoped, "ask", {}, { session: 7 }));
  check(
    "input_required: answered by the calling session and resent with its state",
    JSON.stringify(answered.answer) === JSON.stringify({ action: "accept", content: { x: "from 7" } }) && answered.state === "r1",
    answered,
  );
  const legacy = parse(await host.callTool(plain, "ask_legacy", {}, { session: 9 }));
  check(
    "server-initiated form on a private connection goes to its session",
    asked.some((q) => q.session === 9) && (legacy.answer as { action?: string } | undefined)?.action === "accept",
    { asked, legacy },
  );

  // ── Resources ──
  const view = await host.readResource(plain, "ui://fixture/view.html");
  check("resource: html", view.html === "<p>fixture</p>");
  check("resource: declared csp and permissions", Array.isArray(view.csp?.connectDomains) && view.permissions?.loopbackNetwork !== undefined);
  let missing: unknown;
  await host.readResource(plain, "ui://fixture/nope.html").catch((error: unknown) => (missing = error));
  check("resource: an unknown uri is not_found", missing instanceof McpAppsError && missing.code === "not_found");

  // ── Idle connections close ──
  const before = parse(await host.callTool(plain, "whoami", {})).pid;
  await new Promise((resolve) => setTimeout(resolve, 500));
  const after = parse(await host.callTool(plain, "whoami", {})).pid;
  check("idle: a connection unused past idleMs is closed and reopened", before !== after, [before, after]);
} finally {
  host.reset();
}

console.log(failed === 0 ? "\nall mcp-apps checks passed" : `\n${failed} mcp-apps check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
