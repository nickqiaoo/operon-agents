import { isInputRequiredResult, Client, type ClientOptions, type Implementation, type InputResponses, type McpSubscription as ListenStream } from "@modelcontextprotocol/client";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import type { McpClient, McpInputs, McpTaskSnapshot } from "./client.ts";
import type { MCPToolResult } from "./types.ts";

export function createSdkClient(info: Implementation, options: ClientOptions, protocol?: "auto" | "legacy" | "2026-07-28"): Client {
  return new Client(info, {
    ...options,
    versionNegotiation: { mode: protocol === "2026-07-28" ? { pin: protocol } : protocol ?? "auto" },
  });
}

export interface SdkOptions {
  name: string;
  roots?: { uri: string; name?: string }[];
  protocol?: "auto" | "legacy" | "2026-07-28";
  webhook?: { url: string; secretProvider?: () => string };
  toolTimeoutMs?: number;
}

export function createAgentClient(config: SdkOptions, changed: () => void) {
  const tasks = new TasksClientExtension();
  const events = new EventsClientExtension({ webhook: config.webhook });
  const client = createSdkClient({ name: "operon", version: "1.0.0" }, {
    capabilities: { ...(config.roots && { roots: { listChanged: false } }), elicitation: { form: {} } },
    extensions: [tasks, events],
    listChanged: {
      tools: { autoRefresh: false, debounceMs: 0, onChanged: changed },
      resources: { autoRefresh: false, onChanged: () => {} },
      prompts: { autoRefresh: false, onChanged: () => {} },
    },
  }, config.protocol);
  if (config.roots) client.setRequestHandler("roots/list", () => ({ roots: config.roots! }));
  // Legacy server-initiated requests on a pooled connection have no session identity.
  client.setRequestHandler("elicitation/create", () => ({ action: "decline" }));

  function connected(): McpClient {
    const caps = client.getServerCapabilities() ?? {};
    const modern = client.getProtocolEra() === "modern";
    const canTask = modern && !!caps.extensions?.[tasks.id];
    const callOnce: McpClient["tools"]["call"] = async (name, args, options) => {
      const params = {
        name, ...(args && { arguments: args }), ...(options?.meta && { _meta: options.meta }),
        ...(options?.inputResponses && { inputResponses: options.inputResponses as InputResponses, requestState: options.requestState }),
      };
      const request = { signal: options?.signal, timeout: config.toolTimeoutMs, onprogress: options?.onProgress, allowInputRequired: true };
      const outcome = canTask ? await tasks.callTool(params, request)
        : { kind: "result" as const, result: await client.callTool(params, request) };
      if (outcome.kind === "task") return { type: "task", task: outcome.task };
      const result = outcome.result;
      if (isInputRequiredResult(result)) {
        return { type: "input_required", inputRequests: (result.inputRequests ?? {}) as McpInputs, requestState: result.requestState };
      }
      return { type: "complete", result: result as MCPToolResult };
    };
    return {
      name: config.name, capabilities: { ...caps },
      protocolVersion: client.getNegotiatedProtocolVersion() ?? "legacy",
      tools: {
        list: async () => (await client.listTools()).tools,
        async call(name, args, options) {
          let responses = options?.inputResponses;
          let state = options?.requestState;
          for (let round = 0; round < 8; round++) {
            const outcome = await callOnce(name, args, { ...options, inputResponses: responses, requestState: state });
            if (outcome.type !== "input_required" || !config.roots) return outcome;
            const inputs = Object.entries(outcome.inputRequests);
            if (!inputs.length || !inputs.every(([, item]) => item.method === "roots/list")) return outcome;
            responses = Object.fromEntries(inputs.map(([key]) => [key, { roots: config.roots }]));
            state = outcome.requestState;
          }
          throw new Error("MCP roots round limit exceeded");
        },
      },
      ...(canTask && { tasks: {
        get: async (id, signal) => await tasks.get(id, { signal }) as McpTaskSnapshot,
        update: (id, answers, signal) => tasks.update(id, answers as InputResponses, { signal }),
        cancel: id => tasks.cancel(id, { timeout: 5000 }),
      } }),
      ...(events.supported && { events: {
        list: async () => (await events.list()).events,
        subscribe: request => events.subscribe(request),
        ...(config.webhook && { webhookHandler: () => events.createWebhookHandler() }),
      } }),
      ...(caps.resources && { resources: resourceClient(client, modern) }),
      ...(caps.prompts && { prompts: {
        list: async () => (await client.listPrompts()).prompts,
        get: (name, args) => client.getPrompt({ name, arguments: args }),
      } }),
    };
  }
  return { client, connected };
}

function resourceClient(client: Client, modern: boolean): NonNullable<McpClient["resources"]> {
  const watches = new Map<string, { callbacks: Set<() => void>; ready: Promise<ListenStream | undefined> }>();
  client.setNotificationHandler("notifications/resources/updated", ({ params }) => {
    for (const notify of watches.get(params.uri)?.callbacks ?? []) notify();
  });
  return {
    list: async () => (await client.listResources()).resources,
    templates: async () => (await client.listResourceTemplates()).resourceTemplates,
    read: uri => client.readResource({ uri }),
    async subscribe(uri, changed) {
      let watch = watches.get(uri);
      if (!watch) {
        const ready = modern ? client.listen({ resourceSubscriptions: [uri] })
          : client.subscribeResource({ uri }).then(() => undefined);
        watch = { callbacks: new Set(), ready };
        watches.set(uri, watch);
      }
      const notify = () => changed();
      watch.callbacks.add(notify);
      let stream;
      try { stream = await watch.ready; }
      catch (error) { if (watches.get(uri) === watch) watches.delete(uri); throw error; }
      return async () => {
        if (!watch.callbacks.delete(notify) || watch.callbacks.size > 0) return;
        watches.delete(uri);
        if (stream) await stream.close();
        else await client.unsubscribeResource({ uri });
      };
    },
  };
}
