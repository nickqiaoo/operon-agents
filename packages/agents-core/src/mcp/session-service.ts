import { Ajv2020 } from "ajv/dist/2020.js";
import { z } from "zod";
import type { SessionContext } from "../capabilities/capability.ts";
import type { BackgroundManager } from "../capabilities/background/manager.ts";
import type { Tool, ToolRunContext } from "../tool/types.ts";
import { defineTool } from "../tool/define.ts";
import { ToolAccesses } from "../tool/access.ts";
import type { McpServersHandle } from "./manager.ts";
import type { MCPServer } from "./server.ts";
import type { McpAnswers, McpArguments, McpCallResult, McpClient, McpEventDefinition, McpInputs, McpSubscription, McpSubscriptionOptions, McpTaskHandle } from "./client.ts";
import { McpWork, type McpWorkSpec } from "./work.ts";
import { inputAnswers, requestInput } from "./input.ts";

export interface McpRuntimeOptions {
  readonly autoBackgroundMs?: number;
  /** Delegated sessions without an independent refresh schedule follow remote calls in their turn. */
  readonly foregroundOnly?: boolean;
  /** Default true. Set false if the host can wake the session when a remote job changes.
   *  An open session still polls. Local streams and in-flight calls always hold the session. */
  readonly keepSessionAliveForTasks?: boolean;
  /** Supply for remote tasks which can ask for input after the initiating turn has ended. */
  readonly elicit?: (request: { sessionId: string; server: string; remoteTaskId?: string; inputs: McpInputs; signal: AbortSignal }) => Promise<McpAnswers>;
  /** Enables agent-driven subscriptions. Rechecked before resuming persisted subscriptions. */
  readonly approveSubscription?: (request: { sessionId: string; server: string; name: string; arguments: McpArguments; restoring: boolean }) => boolean | Promise<boolean>;
}

type SessionConnections = Pick<McpServersHandle, "current" | "listTools" | "list" | "reconnect" | "onStatusChange">;

export interface McpSessionService extends Omit<SessionConnections, "current"> {
  tools: { list: McpServersHandle["listTools"] };
  tasks: {
    /** Local task ids, including input requests that arrived after the initiating turn ended. */
    pendingInput(taskId: string): McpInputs | undefined;
    respond(taskId: string, answers: McpAnswers | string): void;
  };
  resources: {
    list(server: string): ReturnType<NonNullable<McpClient["resources"]>["list"]>;
    templates(server: string): ReturnType<NonNullable<McpClient["resources"]>["templates"]>;
    read(server: string, uri: string): ReturnType<NonNullable<McpClient["resources"]>["read"]>;
    subscribe(server: string, uri: string, changed: () => void): Promise<() => Promise<void>>;
  };
  prompts: {
    list(server: string): ReturnType<NonNullable<McpClient["prompts"]>["list"]>;
    get(server: string, name: string, args?: Record<string,string>): ReturnType<NonNullable<McpClient["prompts"]>["get"]>;
  };
  events: {
    list(server: string): Promise<readonly McpEventDefinition[]>;
    subscribe(server: string, name: string, args?: McpArguments, options?: Omit<McpSubscriptionOptions, "name" | "arguments">): Promise<McpSubscription>;
    watch(server: string, name: string, args?: McpArguments): Promise<string>;
  };
}

export class McpSessionRuntime {
  readonly context: SessionContext;
  readonly options: McpRuntimeOptions;
  readonly ownerKey?: string;
  readonly service: McpSessionService;
  readonly active = new Map<string, McpWork>();
  private readonly connections: SessionConnections;
  private readonly cleanups = new Set<() => Promise<void>>();
  private readonly pendingInputs = new Map<string, { inputs: McpInputs; resolve: (value: McpAnswers) => void }>();
  private readonly undefine?: () => void;
  private closed = false;

  constructor(context: SessionContext, handle: SessionConnections, options: McpRuntimeOptions = {}, ownerKey?: string) {
    this.context = context;
    this.connections = handle;
    this.ownerKey = ownerKey;
    this.options = options;
    const feature = <K extends "resources" | "prompts" | "events">(server: string, key: K): NonNullable<McpClient[K]> => {
      const value = this.client(server)?.[key];
      if (!value) throw new Error("MCP server " + server + " does not support " + key);
      return value;
    };
    this.service = {
      list: () => handle.list(), listTools: name => handle.listTools(name),
      reconnect: name => handle.reconnect(name),
      onStatusChange: listener => {
        const off = handle.onStatusChange(listener);
        const cleanup = async () => off();
        this.cleanups.add(cleanup);
        return () => { if (this.cleanups.delete(cleanup)) off(); };
      },
      tools: { list: name => handle.listTools(name) },
      tasks: {
        pendingInput: id => this.pendingInputs.get(id)?.inputs,
        respond: (id, answers) => {
          const pending = this.pendingInputs.get(id);
          if (!pending) throw new Error("No MCP input pending for " + id);
          const validated = inputAnswers(pending.inputs, answers);
          this.pendingInputs.delete(id);
          pending.resolve(validated);
        },
      },
      resources: {
        list: async server => feature(server, "resources").list(),
        templates: async server => feature(server, "resources").templates(),
        read: async (server, uri) => feature(server, "resources").read(uri),
        subscribe: async (server, uri, notify) => this.own(await feature(server, "resources").subscribe(uri, notify)),
      },
      prompts: {
        list: async server => feature(server, "prompts").list(),
        get: async (server, name, args) => feature(server, "prompts").get(name, args),
      },
      events: {
        list: async server => feature(server, "events").list(),
        subscribe: async (server, name, args = {}, opts = {}) => {
          if (this.background?.remoteOnly) throw new Error("Session event subscriptions are disabled");
          const events = feature(server, "events");
          await this.validate(server, name, args);
          const stream = await events.subscribe({ ...opts, name, arguments: args });
          const cancel = await this.own(() => stream.cancel());
          return {
            get cursor() { return stream.cursor; },
            get deliveryMode() { return stream.deliveryMode; },
            [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](), cancel,
          };
        },
        watch: (server, name, args = {}) => this.watch(server, name, args),
      },
    };
    this.undefine = this.background?.define({
      kind: "mcp",
      readOutput: async record => {
        if (record.kind !== "mcp" || record.sessionId !== context.sessionId || record.ownerKey !== ownerKey) return;
        const result = record.outputRef?.kind === "store" ? await context.store?.getState(record.outputRef.address) : undefined;
        return result != null ? JSON.stringify(result) : record.result;
      },
      restore: async record => {
        if (record.kind !== "mcp" || (!record.remoteTaskId && !record.subscription)) return "lost";
        if (record.sessionId !== context.sessionId || !record.serverFingerprint || record.ownerKey !== ownerKey || !this.client(record.serverName, record.serverFingerprint)) return "parked";
        let validPayload: ((data: unknown) => boolean) | undefined;
        if (record.subscription) {
          const { name, arguments: args } = record.subscription;
          if (!await this.approved(record.serverName, name, args, true)) return "parked";
          try { validPayload = await this.validate(record.serverName, name, args); }
          catch (error) {
            this.warn("MCP subscription unavailable: " + String(error));
            return "parked";
          }
        }
        return new McpWork(this, {
          ownerKey, serverName: record.serverName, serverFingerprint: record.serverFingerprint, toolName: record.toolName,
          remoteTaskId: record.remoteTaskId, pollIntervalMs: record.pollIntervalMs, expiresAt: record.expiresAt,
          remoteStatus: record.remoteStatus, toolCallId: record.toolCallId, subscription: record.subscription,
          parentAddress: record.parentAddress,
        }, { validPayload, outputKey: record.outputRef?.kind === "store" ? record.outputRef.address : undefined });
      },
    });
  }

  get background() { return this.context.background; }
  async open(): Promise<void> {
    const restore = () => this.background?.restoreKind("mcp").catch(error => this.warn(String(error)));
    const off = this.connections.onStatusChange(view => { if (view.status === "connected") void restore(); });
    this.cleanups.add(async () => off());
    await restore();
  }

  private async own(cancel: () => Promise<void>): Promise<() => Promise<void>> {
    if (this.closed) { await cancel(); throw new Error("MCP session closed"); }
    const cleanup = async () => { if (this.cleanups.delete(cleanup)) await cancel(); };
    this.cleanups.add(cleanup);
    return cleanup;
  }

  client(name: string, fingerprint?: string): McpClient | undefined {
    if (this.closed) return;
    const server = this.connections.current?.(name);
    if (fingerprint && server?.fingerprint !== fingerprint) return;
    return server?.clientView;
  }

  answer(server: string, inputs: McpInputs, signal: AbortSignal, remoteTaskId?: string): Promise<McpAnswers> | undefined {
    return this.options.elicit?.({ server, inputs, signal, remoteTaskId, sessionId: this.context.sessionId });
  }

  async request(work: McpWork, inputs: McpInputs, signal: AbortSignal, remoteTaskId: string): Promise<McpAnswers> {
    const answer = await this.answer(work.serverName, inputs, signal, remoteTaskId)
      ?? await requestInput(inputs, work.origin, signal);
    if (answer) return inputAnswers(inputs, answer);
    signal.throwIfAborted();
    // No turn is running to suspend. The remote task owns the request and presents it
    // again on tasks/get after a reopen, so don't persist user answers locally.
    return new Promise<McpAnswers>((resolve, reject) => {
      const abort = () => {
        this.pendingInputs.delete(work.id);
        reject(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      this.pendingInputs.set(work.id, { inputs, resolve: value => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      } });
      this.warn("MCP task " + work.id + " requires input");
    });
  }

  /** The task for a request already in flight; the caller hands it to the task registry. */
  adopt(server: MCPServer, toolName: string, ctx: ToolRunContext, call: { request: () => Promise<McpCallResult>; controller: AbortController }): McpWork {
    this.assertOpen();
    return new McpWork(this, this.specOf(server, toolName, ctx), { call, origin: ctx.responder && ctx });
  }

  /** Follow a job the server is running on its own. */
  track(server: MCPServer, toolName: string, ctx: ToolRunContext, remote: McpTaskHandle): string {
    return this.register(new McpWork(this, this.specOf(server, toolName, ctx), { remote, origin: ctx.responder && ctx }));
  }

  private specOf(server: MCPServer, toolName: string, ctx: ToolRunContext): McpWorkSpec {
    return {
      serverName: server.name, serverFingerprint: server.fingerprint ?? "", ownerKey: this.ownerKey, toolName,
      toolCallId: ctx.toolCallId, parentAddress: ctx.address,
    };
  }

  private assertOpen(): BackgroundManager {
    if (!this.background || this.closed) throw new Error("MCP tracking requires an open session with background tasks");
    return this.background;
  }

  private register(work: McpWork): string { return this.assertOpen().registerTask(work); }

  private async validate(server: string, name: string, args: McpArguments): Promise<(data: unknown) => boolean> {
    const definition = (await this.service.events.list(server)).find(item => item.name === name);
    if (!definition) throw new Error("Unknown MCP event " + name);
    const ajv = new Ajv2020({ strict: false, validateFormats: false, ownProperties: true });
    if (!ajv.validate(definition.inputSchema, args)) throw new Error("Invalid subscription arguments: " + ajv.errorsText());
    const validate = ajv.compile(definition.payloadSchema);
    if ("$async" in validate && validate.$async) throw new Error("An MCP event schema must validate synchronously");
    return data => validate(data) === true;
  }

  private async approved(server: string, name: string, args: McpArguments, restoring: boolean): Promise<boolean> {
    if (this.background?.remoteOnly) return false;
    return await this.options.approveSubscription?.({ sessionId: this.context.sessionId, server, name, arguments: args, restoring }) === true;
  }

  async watch(server: string, name: string, args: McpArguments, ctx?: ToolRunContext): Promise<string> {
    const endpoint = this.connections.current?.(server);
    if (!endpoint?.fingerprint) throw new Error("Unknown MCP server " + server);
    const validPayload = await this.validate(server, name, args);
    if (!await this.approved(server, name, args, false)) throw new Error("MCP subscription denied");
    if (this.connections.current?.(server) !== endpoint) throw new Error("MCP server changed during approval");
    return this.register(new McpWork(this, {
      ownerKey: this.ownerKey, serverName: server, serverFingerprint: endpoint.fingerprint, toolName: name,
      toolCallId: ctx?.toolCallId, parentAddress: ctx?.address,
      subscription: { name, arguments: args, cursor: null, recentIds: [] },
    }, { validPayload }));
  }

  warn(message: string): void {
    this.context.events.emit({ type: "warning", sessionId: this.context.sessionId, address: "main", message });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.undefine?.();
    await Promise.allSettled([
      ...Array.from(this.active.values(), work => work.release()),
      ...Array.from(this.cleanups, cleanup => cleanup()),
    ]);
    this.cleanups.clear();
    await this.background?.flush();
  }
}

export function subscriptionTools(runtime: McpSessionRuntime): Tool[] {
  if (!runtime.options.approveSubscription || !runtime.background || runtime.background.remoteOnly) return [];
  const servers = runtime.service.list().filter(s => runtime.client(s.name)?.events).map(s => s.name);
  if (!servers.length) return [];
  const server = z.enum(servers);
  return [
    defineTool({
      name: "ListMcpEvents", description: "List the events available for subscription on an MCP server.",
      parameters: z.object({ server }),
      resolve: args => ({
        approvalRule: "ListMcpEvents", accesses: ToolAccesses.none(),
        run: async () => ({ content: [{ type: "text", text: JSON.stringify(await runtime.service.events.list(args.server)) }] }),
      }),
    }),
    defineTool({
      name: "SubscribeMcpEvent", description: "Subscribe to external events. Stop the returned task with BackgroundStop.",
      parameters: z.object({ server, name: z.string(), arguments: z.record(z.string(), z.unknown()).optional() }),
      resolve: args => ({
        approvalRule: "SubscribeMcpEvent", accesses: ToolAccesses.all(),
        run: async ctx => {
          if (ctx.nested || (ctx.address && ctx.address !== "main")) throw new Error("Subscriptions require the main conversation");
          const id = await runtime.watch(args.server, args.name, args.arguments ?? {}, ctx);
          return { content: [{ type: "text", text: "Subscribed. task_id: " + id }] };
        },
      }),
    }),
  ];
}
