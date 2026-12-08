// A stdio MCP App server for e2e-mcp-apps.ts. Reports its pid and the request `_meta` so the test
// can count connections and see what the host sent. `SESSION_SCOPED=1` declares `operon/sessionScoped`.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const MIME = "text/html;profile=mcp-app";
const VIEW = "ui://fixture/view.html";
const sessionScoped = process.env.SESSION_SCOPED === "1";

const server = new Server(
  { name: "app-fixture", version: "0.0.0" },
  {
    capabilities: {
      tools: {},
      resources: {},
      ...(sessionScoped ? { extensions: { "operon/sessionScoped": {} } } : {}),
    },
  },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: "whoami", inputSchema: { type: "object", properties: {} } },
    {
      name: "show",
      inputSchema: { type: "object", properties: {} },
      _meta: { ui: { resourceUri: VIEW }, "openai/ui": { entrypoints: [{ type: "thread" }] } },
    },
    { name: "app_only", inputSchema: { type: "object", properties: {} }, _meta: { ui: { visibility: ["app"] } } },
    { name: "ask", inputSchema: { type: "object", properties: {} } },
    { name: "ask_legacy", inputSchema: { type: "object", properties: {} } },
  ],
}));

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [{ uri: VIEW, name: "view", mimeType: MIME, _meta: { "openai/ui": { availableDisplayModes: ["inline", "fullscreen"] } } }],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => ({
  contents: [
    {
      uri: request.params.uri,
      mimeType: MIME,
      text: "<p>fixture</p>",
      _meta: {
        ui: { csp: { connectDomains: ["http://127.0.0.1:1"] } },
        "openai/ui": { permissions: { loopbackNetwork: {} } },
      },
    },
  ],
}));

const params = { mode: "form", message: "Pick", requestedSchema: { type: "object", properties: { x: { type: "string" } } } };
const report = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });

// Accepts the request-scoped input fields (`inputResponses`, `requestState`) on tools/call.
const CallSchema = CallToolRequestSchema.extend({
  params: CallToolRequestSchema.shape.params.extend({
    requestState: z.string().optional(),
    inputResponses: z.record(z.string(), z.unknown()).optional(),
  }),
});

server.setRequestHandler(CallSchema, async (request) => {
  const { name, _meta: meta, inputResponses } = request.params;
  if (name === "ask") {
    if (inputResponses === undefined) {
      return {
        resultType: "input_required",
        requestState: "r1",
        inputRequests: { pick: { method: "elicitation/create", params } },
      } as never;
    }
    return report({ answer: inputResponses.pick, state: request.params.requestState });
  }
  if (name === "ask_legacy") {
    const answer = await server.request({ method: "elicitation/create", params }, z.object({ action: z.string() }).passthrough());
    return report({ answer });
  }
  return report({ pid: process.pid, meta: meta ?? null });
});

await server.connect(new StdioServerTransport());
