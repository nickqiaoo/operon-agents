/**
 * The host half of MCP transport admission: `defaultCapabilities` passes the host's statement
 * (`policy.allowedMcpTransports`) down to every MCP capability it builds.
 *
 * Core owns the refusal (`e2e-mcp-transport-admission.ts` in agents-core pins it). What is
 * verified here is only that a server host CAN state the rule once, at the place it assembles
 * capabilities, and have it reach both the workspace servers and a session's own overlay.
 */
import { defaultCapabilities, McpTransportNotPermittedError, type SessionCapabilityContext } from "../src/advanced.ts";
import { McpServerConfigSchema } from "operon-agents-core";
import type { McpServerConfig, SessionPolicy } from "operon-agents-core";

const checks: Array<[string, boolean]> = [];
function check(label: string, ok: boolean): void {
  checks.push([label, ok]);
  console.log(ok ? `✅ ${label}` : `❌ ${label}`);
}

const STDIO: McpServerConfig = McpServerConfigSchema.parse({ command: "npx", args: ["-y", "some-server"] });
const HTTP: McpServerConfig = McpServerConfigSchema.parse({ transport: "http", url: "https://mcp.example.com/sse" });

/** What the harness hands a capability factory for a session that sees `servers`. */
function createCapabilityContext(servers: Record<string, McpServerConfig>, policy: SessionPolicy = {}): SessionCapabilityContext {
  return { sessionId: "s", workDir: "/tmp", config: { mcp: { servers } }, shared: {}, bindings: {}, policy };
}

function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error;
  }
}

function main(): void {
  const refused = thrownBy(() => defaultCapabilities(createCapabilityContext({ local: STDIO }, { allowedMcpTransports: ["http"] })));
  check("a stdio server is refused while capabilities are assembled on an http-only host", refused instanceof McpTransportNotPermittedError);

  // Servers offered beside the session's configuration (a directory's, a plugin's) are held to it too.
  const offered = { ...createCapabilityContext({}, { allowedMcpTransports: ["http"] }), config: {} };
  const beside = thrownBy(() => defaultCapabilities(offered, { workspaceMcp: { pool: undefined!, servers: { local: STDIO } } }));
  check("a stdio server the host offers is refused too", beside instanceof McpTransportNotPermittedError);

  check(
    "http servers assemble normally on an http-only host",
    thrownBy(() => defaultCapabilities(createCapabilityContext({ remote: HTTP }, { allowedMcpTransports: ["http"] }))) === undefined,
  );
  check(
    "strict isolation alone rules out stdio",
    thrownBy(() => defaultCapabilities(createCapabilityContext({ local: STDIO }, { strictIsolation: true }))) instanceof McpTransportNotPermittedError,
  );
  // A local host states nothing and keeps every transport, and the capability is actually built.
  const local = defaultCapabilities(createCapabilityContext({ local: STDIO }));
  check("a host that states nothing still runs stdio", local.some((c) => c.name === "mcp"));

  const passed = checks.filter(([, ok]) => ok).length;
  const total = checks.length;
  console.log(`\n${passed}/${total} checks passed`);
  if (passed === total) {
    console.log("✅ MCP TRANSPORT HOST E2E PASS — defaultCapabilities carries the host's transport statement");
  } else {
    console.log("❌ MCP TRANSPORT HOST E2E FAIL");
    process.exit(1);
  }
}

main();
