import type { Environment, EventSink, SteerBus } from "operon-agents-core";
import { ServiceUnavailableError, isProbeProperty } from "./services.ts";
import type { AgentRecord, HeadlessCommand } from "operon-agents-core";
import type {
  CapabilityProviderHooks,
  ProviderHookContext,
  RunContext,
  CompactionGate,
  Injector,
  LoopHooks,
  SessionContext,
  SessionControls,
  SessionStore,
  SteerChannel,
  SteerContent,
  SteerReceipt,
  StepHookContext,
  Tool,
  ToolExecutionHookContext,
  ToolResult,
  ToolResultContent,
} from "operon-agents-core";
import {
  appendAudit, composeCompactionGates, composeLoopHooks, composeProviderHooks, getValidator, tagToolSource, validateValue,
} from "operon-agents-core";
import type {
  ExtensionAPI,
  ExtensionActions,
  ExtensionDefinition,
  ExtensionEventContext,
  ExtensionEventMap,
  ExtensionEventName,
  ExtensionHost,
  ExtensionHandler,
  ExtensionResultMap,
  ExtensionSessionEventContext,
  ExtensionToolSpec,
  SessionEndReason,
  SessionStartReason,
} from "./types.ts";

/** Decision points block the loop, so they get room to do real work (network, subprocess). */
const DECISION_TIMEOUT_MS = 30_000;
/** Observers must not become latency: a slow one is dropped, not waited on. */
const OBSERVE_TIMEOUT_MS = 1_000;

const OBSERVE_EVENTS: ReadonlySet<ExtensionEventName> = new Set<ExtensionEventName>([
  "session.start",
  "session.end",
  // Runs after the HTTP response arrives but BEFORE its body is consumed — a slow handler
  // here is latency on every streamed token, so it gets the short budget.
  "provider.response",
]);


interface RegisteredHandler<K extends ExtensionEventName = ExtensionEventName> {
  readonly extensionId: string;
  readonly timeoutMs: number | undefined;
  readonly handler: ExtensionHandler<K>;
}

/**
 * Events that decide whether a tool may run. A handler of one that throws or times out has not
 * said yes, so the call is refused; everywhere else a failed handler is skipped and the run goes on.
 */
const GUARD_EVENTS: ReadonlySet<ExtensionEventName> = new Set<ExtensionEventName>(["tool.call", "tool.authorize"]);
const PROVIDER_EVENTS = ["provider.headers", "provider.payload", "provider.response"] as const;

type HookInput<S extends keyof LoopHooks> = Parameters<NonNullable<LoopHooks[S]>>[0];
type HookOutput<S extends keyof LoopHooks> = Awaited<ReturnType<NonNullable<LoopHooks[S]>>>;

/**
 * The session services the extensions capability declares (see `extensionsCapability`). Named
 * here because this is where they are used; the declaration that fills it lives next to the
 * capability, so the two can be checked against each other by eye.
 */
export interface ExtensionServices {
  readonly environment: Environment;
  readonly events: EventSink;
  readonly steer: SteerBus;
  readonly controls: SessionControls;
  readonly readLog: () => Promise<readonly AgentRecord[]>;
  readonly store: SessionStore | undefined;
}

/** One extension's isolated registrations, handler deadlines and teardown. */
export class ExtensionRuntime {
  readonly definition: ExtensionDefinition;
  private readonly handlers = new Map<ExtensionEventName, RegisteredHandler[]>();
  private readonly tools = new Map<string, Tool>();
  private readonly injectors: Injector[] = [];
  /** Slash commands, filled in place by `api.registerCommand` — the capability's `commands`. */
  readonly commands: HeadlessCommand[] = [];
  /** The host-facing control surface published via `api.expose`. */
  private exposed: unknown;
  /** `session()`'s cleanup plus every registration, undone in reverse. */
  private teardown: (() => void | Promise<void>) | undefined;
  /** False until `session` has run, and again once the extension is closed: every `actions` /
   *  `api` closure it still holds turns into a warn-and-noop — a detached extension must not
   *  keep steering the session. */
  private live = false;
  /** The session binding: the services the capability DECLARED, plus the session's id/signal. */
  private session: (SessionContext & ExtensionServices) | undefined;
  private run: RunContext | undefined;
  /** Snapshot of the last assembled registry, refreshed once per turn by `filterTools`. */
  private allToolNames: readonly string[] = [];
  /** `null` = unrestricted. Set by `actions.setActiveTools`; applied at the next assembly. */
  private activeToolNames: ReadonlySet<string> | null = null;
  private reportingWarning = false;

  /** Harness reach. Absent when the capability is built standalone (bare Runner / tests). */
  private readonly host: ExtensionHost | undefined;
  /** This session's argument for the extension (`createSession({ config: { extensions: { [id]: … } } })`). */
  private readonly params: unknown;
  /** What `session.start` reports: `attach` for an extension added to a live session. */
  private readonly startReason: SessionStartReason;

  constructor(
    definition: ExtensionDefinition,
    options: { readonly host?: ExtensionHost; readonly params?: unknown; readonly startReason?: SessionStartReason } = {},
  ) {
    if (!definition.id.trim()) throw new Error("extension id must not be empty");
    // Slug only, colons forbidden: records and state scope by the "extension:<id>:" prefix,
    // so an id containing ":" would make one extension's bucket swallow another's.
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(definition.id)) {
      throw new Error(`extension id "${definition.id}" must be a slug ([A-Za-z0-9_.-], no colons)`);
    }
    this.definition = definition;
    this.host = options.host;
    this.params = options.params;
    this.startReason = options.startReason ?? "open";
  }

  get id(): string {
    return this.definition.id;
  }

  // ==========================================================================
  // Lifecycle
  // ==========================================================================

  /** Failed setup unwinds only this extension’s registrations. */
  async open(services: ExtensionServices, ctx: SessionContext): Promise<void> {
    this.session = { ...ctx, ...services };
    if (!(await this.setupExtension(this.definition))) throw new Error(`extension "${this.id}" session() failed`);
    for (const registered of [...this.getHandlers("session.start")]) {
      await this.invoke("session.start", registered, { ...this.sessionContext(this.id), reason: this.startReason });
    }
    if (this.startReason === "attach") await this.logChange("attached");
  }

  attachRun(ctx: RunContext): void {
    this.run = ctx;
  }

  detachRun(): void {
    this.run = undefined;
  }

  /** Fire `session.end` while the handlers are still registered, then unwind everything. */
  async close(reason: SessionEndReason = "close"): Promise<void> {
    if (this.session && this.live) {
      for (const registered of [...this.getHandlers("session.end")]) {
        await this.invoke("session.end", registered, { ...this.sessionContext(this.id), reason });
      }
    }
    this.live = false;
    const teardown = this.teardown;
    this.teardown = undefined;
    if (teardown) {
      try {
        await teardown();
      } catch (error) {
        await this.warn(this.id, `teardown failed: ${messageOf(error)}`);
      }
    }
    if (reason === "detach") await this.logChange("detached");
    this.commands.length = 0;
    this.exposed = undefined;
    this.injectors.length = 0;
    // The session binding stays: a closure the extension stashed must still be able to say, into
    // the event stream, that it was ignored because the extension is gone.
  }

  /** The control surface published via `api.expose`; undefined when nothing is (or it was
   *  disposed, or the extension is closed). */
  exposedHandle<T = unknown>(): T | undefined {
    return this.exposed as T | undefined;
  }

  /** Runs one extension's `session` and files its scope. Failure ⇒ skipped, contributions undone. */
  private async setupExtension(definition: ExtensionDefinition): Promise<boolean> {
    const params = this.params;
    // A definition with a shared half reaches a session only after that half ran — the harness
    // ran `harness` once and registered the result under the id. Not registered ⇒ it was handed
    // to a session directly instead of being registered — a programming error, so it throws
    // rather than being skipped.
    const sharedHalf = definition.harness !== undefined;
    if (sharedHalf && this.host?.services?.has(definition.id) !== true) {
      throw new Error(
        `extension "${definition.id}" has a shared half but no service "${definition.id}" is reachable from this session — its harness half never ran. Register it in createHarness({ extensions }) or load it from extensionDir; a definition with a shared half cannot be handed to a session directly`,
      );
    }
    const shared = sharedHalf ? this.serviceHandle(definition.id, definition.id) : undefined;
    const registrations: Array<() => void> = [];
    this.live = true;
    try {
      // `uses`: checked at registration, re-checked here (a provider may have unloaded since)
      // and handed in resolved — an extension never looks a service up by name.
      const services: Record<string, unknown> = {};
      for (const name of definition.uses ?? []) {
        if (this.host?.services?.has(name) !== true) throw new Error(`uses "${name}": no such service is registered`);
        services[name] = this.serviceHandle(definition.id, name);
      }
      const setup = Promise.resolve(definition.session(this.createApi(definition, registrations), { shared, params, services }));
      const teardown = await withTimeout(setup, definition.timeoutMs ?? DECISION_TIMEOUT_MS).catch((error) => {
        // Cooperative teardown for a setup that finishes after its deadline.
        void setup.then((late) => late?.()).catch(() => {});
        throw error;
      });
      this.teardown = async () => {
        try {
          if (teardown) await withTimeout(Promise.resolve(teardown()), definition.timeoutMs ?? DECISION_TIMEOUT_MS);
        } finally {
          for (const dispose of [...registrations].reverse()) dispose();
        }
      };
      return true;
    } catch (error) {
      this.live = false;
      for (const dispose of [...registrations].reverse()) dispose();
      await this.warn(definition.id, `session() failed; extension skipped: ${messageOf(error)}`);
      return false;
    }
  }

  /**
   * Durable audit trail of when this extension joined or left the session — written to the
   * session's audit shard, which nothing replays from.
   */
  private async logChange(kind: "attached" | "detached"): Promise<void> {
    const extensionId = this.id;
    const store = this.session?.store;
    if (!store) return;
    try {
      await appendAudit(store, { type: "custom", name: `extensions.${kind}`, data: { extensionId } });
    } catch (error) {
      await this.warn(extensionId, `failed to journal extension ${kind}: ${messageOf(error)}`);
    }
  }

  listTools(): readonly Tool[] {
    return [...this.tools.values()];
  }

  listInjectors(): readonly Injector[] {
    return this.injectors;
  }

  /**
   * The capability's `ToolFilter`. Snapshots the full registry (so `getAllTools` has something
   * to report) and applies the active-tool restriction, if any. Identity-returns when nothing
   * is restricted, which lets the caller skip rebuilding the deferred-name set.
   */
  filterTools = (tools: readonly Tool[]): readonly Tool[] => {
    this.allToolNames = tools.map((tool) => tool.schema.name);
    const allow = this.activeToolNames;
    if (allow === null) return tools;
    return tools.filter((tool) => allow.has(tool.schema.name));
  };

  // ==========================================================================
  // Dispatch — one method per loop-hook decision point
  // ==========================================================================

  /**
   * The runtime's loop hooks. Each slot turns the engine's context into the event a handler sees;
   * what several handlers of one event add up to (which rewrite chains, who wins) is
   * `composeLoopHooks`' rule, the same one that applies between capabilities. Composed at call
   * time, so a handler registered or disposed mid-run counts from the next event on.
   */
  readonly hooks: LoopHooks = {
    // The caller's input, before guardrails and before anything is journaled. There is no active
    // conversation yet, so this borrows the session context's shape.
    beforeRun: (origin) => this.dispatch("beforeRun", "run.start", origin, (ctx) => ({
      ...this.sessionContext(this.id), address: ctx.address, signal: ctx.signal, agent: ctx.agent, input: ctx.input,
    })),
    beforeStep: (origin) => this.dispatch("beforeStep", "step.start", origin, (ctx) => ({
      ...this.stepContext(ctx), model: ctx.model, context: ctx.context, system: ctx.system,
    })),
    afterStep: (origin) => this.dispatch("afterStep", "step.end", origin, (ctx) => ({
      ...this.stepContext(ctx), model: ctx.model, usage: ctx.usage, stopReason: ctx.stopReason, context: ctx.context,
    })),
    shouldContinueAfterStop: (origin) => this.dispatch("shouldContinueAfterStop", "run.settled", origin, (ctx) => ({
      ...this.stepContext(ctx), model: ctx.model, usage: ctx.usage, stopReason: ctx.stopReason,
    })),
    beforeModelRequest: (origin) => this.dispatch("beforeModelRequest", "model.request", origin, (ctx) => ({
      ...this.stepContext(ctx), model: ctx.model, request: ctx.request, context: ctx.context,
    })),
    afterModelResponse: (origin) => this.dispatch("afterModelResponse", "model.response", origin, (ctx) => ({
      ...this.stepContext(ctx), model: ctx.model, request: ctx.request, response: ctx.response, context: ctx.context,
    })),
    prepareToolExecution: (origin) => this.dispatch("prepareToolExecution", "tool.call", origin, (ctx) => this.toolContext(ctx)),
    authorizeToolExecution: (origin) => this.dispatch("authorizeToolExecution", "tool.authorize", origin, (ctx) => ({
      ...this.toolContext(ctx), plan: ctx.plan,
    })),
    finalizeToolResult: (origin) => this.dispatch("finalizeToolResult", "tool.result", origin, (ctx) => ({
      ...this.toolContext(ctx), result: ctx.result,
    })),
  };

  private async dispatch<S extends keyof LoopHooks, K extends ExtensionEventName>(
    slot: S,
    event: K,
    origin: HookInput<S>,
    view: (ctx: HookInput<S>) => ExtensionEventMap[K],
  ): Promise<HookOutput<S> | undefined> {
    const parts = this.getHandlers(event).map((registered) => ({
      [slot]: (ctx: HookInput<S>) => this.invoke(event, registered, view(ctx)),
    }) as Partial<LoopHooks>);
    const hook = composeLoopHooks(parts)[slot] as ((ctx: HookInput<S>) => Promise<HookOutput<S> | undefined>) | undefined;
    return hook?.(origin);
  }

  private stepContext(ctx: StepHookContext): ExtensionEventContext & { readonly turnId: string; readonly stepNumber: number } {
    return { ...this.eventContext(this.id, ctx), turnId: ctx.turnId, stepNumber: ctx.stepNumber };
  }

  private toolContext(ctx: ToolExecutionHookContext) {
    return { ...this.stepContext(ctx), toolName: ctx.toolCall.name, toolCallId: ctx.toolCall.id, tool: ctx.tool, args: ctx.args };
  }

  /** Not engine-driven: the compaction capability asks this through core's `CapabilityGates`. */
  compactionGate: CompactionGate = (origin) => composeCompactionGates(
    this.getHandlers("compaction.before").map((registered): CompactionGate => async (ctx) => (await this.invoke("compaction.before", registered, {
      ...this.sessionContext(this.id),
      address: ctx.address,
      signal: ctx.signal,
      reason: ctx.reason,
      messages: ctx.messages,
      compactCount: ctx.compactCount,
    })) || undefined),
  )(origin);

  /**
   * `provider.headers` / `payload` / `response`. They fire once per HTTP ATTEMPT, so a retry
   * re-runs them — the contract tells handlers to be idempotent, and the runtime does not try to
   * dedupe on their behalf. Undefined while no such handler is registered, so a request with no
   * provider-tier extension is left byte-identical.
   */
  get providerHooks(): CapabilityProviderHooks | undefined {
    const registered = PROVIDER_EVENTS.reduce((count, event) => count + this.getHandlers(event).length, 0);
    if (registered === 0) return undefined;
    const live = (): CapabilityProviderHooks => composeProviderHooks([
      ...this.getHandlers("provider.headers").map((handler): CapabilityProviderHooks => ({
        headers: async (headers, ctx) => (await this.invoke("provider.headers", handler, { ...this.providerContext(ctx), headers }))?.headers,
      })),
      ...this.getHandlers("provider.payload").map((handler): CapabilityProviderHooks => ({
        payload: async (payload, ctx) => {
          const result = await this.invoke("provider.payload", handler, { ...this.providerContext(ctx), payload });
          return result !== undefined && "payload" in result ? { payload: result.payload } : undefined;
        },
      })),
      ...this.getHandlers("provider.response").map((handler): CapabilityProviderHooks => ({
        response: async (response, ctx) => {
          await this.invoke("provider.response", handler, { ...this.providerContext(ctx), status: response.status, headers: response.headers });
        },
      })),
    ]);
    return {
      headers: async (headers, ctx) => live().headers?.(headers, ctx),
      payload: async (payload, ctx) => live().payload?.(payload, ctx),
      response: async (response, ctx) => live().response?.(response, ctx),
    };
  }

  private providerContext(ctx: ProviderHookContext): ExtensionEventContext & { readonly turnId: string; readonly stepNumber: number } {
    return {
      ...this.eventContext(this.id, { ...(ctx.address !== undefined ? { address: ctx.address } : {}), signal: this.requireSession().signal }),
      turnId: ctx.turnId,
      stepNumber: ctx.stepNumber,
    };
  }

  // ==========================================================================
  // Registration
  // ==========================================================================

  private createApi(definition: ExtensionDefinition, registrations: Array<() => void>): ExtensionAPI {
    const session = this.requireSession();
    return {
      sessionId: session.sessionId,
      userId: this.host?.userId,
      canRunLocalTasks: session.canRunLocalTasks === true,
      on: (event, handler) => {
        if (!this.live) {
          void this.warn(definition.id, `on("${event}") ignored: extension is detached.`);
          return () => undefined;
        }
        const entry: RegisteredHandler = {
          extensionId: definition.id,
          timeoutMs: definition.timeoutMs,
          handler: handler as unknown as ExtensionHandler<ExtensionEventName>,
        };
        const list = this.handlers.get(event) ?? [];
        list.push(entry);
        this.handlers.set(event, list);
        const dispose = () => {
          const index = list.indexOf(entry);
          if (index >= 0) list.splice(index, 1);
        };
        registrations.push(dispose);
        return dispose;
      },
      onEvent: (listener) => {
        if (!this.live) {
          void this.warn(definition.id, "onEvent() ignored: extension is detached.");
          return () => undefined;
        }
        // `session` runs inside `open`, so the session context is already in place.
        const sink = this.session?.events;
        if (sink === undefined) return () => undefined;
        const dispose = sink.subscribe((event) => {
          try {
            listener(event);
          } catch (error) {
            // Observation must never disrupt the run that produced the event.
            void this.warn(definition.id, `onEvent listener failed: ${messageOf(error)}`);
          }
        });
        registrations.push(dispose);
        return dispose;
      },
      registerTool: (toolOrSpec) => {
        // A plain spec (file extensions — no framework imports, so no `defineTool` helper) is
        // expanded here; a real Tool passes through untouched.
        const tool = "schema" in toolOrSpec ? toolOrSpec : toolFromSpec(toolOrSpec);
        if (!this.live) {
          void this.warn(definition.id, `registerTool("${tool.schema.name}") ignored: extension is detached.`);
          return () => undefined;
        }
        const name = tool.schema.name;
        if (this.tools.has(name)) throw new Error(`extension "${definition.id}" registered tool "${name}" twice`);
        this.tools.set(name, tool);
        // Core's toolset assembly reads this tag to fail a collision with ANOTHER capability's
        // tool closed, naming us.
        tagToolSource(tool, definition.id);
        const dispose = () => {
          if (this.tools.get(name) === tool) this.tools.delete(name);
        };
        registrations.push(dispose);
        return dispose;
      },
      registerInjector: (injector) => {
        if (!this.live) {
          void this.warn(definition.id, `registerInjector("${injector.id}") ignored: extension is detached.`);
          return () => undefined;
        }
        this.injectors.push(injector);
        const dispose = () => {
          const index = this.injectors.indexOf(injector);
          if (index >= 0) this.injectors.splice(index, 1);
        };
        registrations.push(dispose);
        return dispose;
      },
      registerCommand: (command) => {
        if (!this.live) {
          void this.warn(definition.id, `registerCommand("/${command.name}") ignored: extension is detached.`);
          return () => undefined;
        }
        const key = command.name.trim().toLowerCase();
        if (this.commands.some((existing) => existing.name.trim().toLowerCase() === key)) {
          throw new Error(`extension "${definition.id}" registered command "/${key}" twice`);
        }
        const headless: HeadlessCommand = {
          name: command.name,
          ...(command.aliases !== undefined ? { aliases: command.aliases } : {}),
          description: command.description,
          run: async (_ctx, args) => command.run(args),
        };
        this.commands.push(headless);
        const dispose = () => {
          const index = this.commands.indexOf(headless);
          if (index >= 0) this.commands.splice(index, 1);
        };
        registrations.push(dispose);
        return dispose;
      },
      emitEvent: (name, data) => {
        if (!this.live) {
          void this.warn(definition.id, `emitEvent("${name}") ignored: extension is detached.`);
          return;
        }
        const session = this.session;
        if (!session) {
          void this.warn(definition.id, `emitEvent("${name}") ignored: no open session.`);
          return;
        }
        void session.events.emit({
          address: "main",
          sessionId: session.sessionId,
          type: "extension",
          extensionId: definition.id,
          name,
          ...(data !== undefined ? { data } : {}),
        });
      },
      expose: (handle) => {
        if (!this.live) {
          void this.warn(definition.id, "expose() ignored: extension is detached.");
          return () => undefined;
        }
        this.exposed = handle;
        const dispose = () => {
          if (this.exposed === handle) this.exposed = undefined;
        };
        registrations.push(dispose);
        return dispose;
      },
      // The engine keeps both, partitioned by the extension id.
      records: () => this.requireSession().records(),
      state: {
        get: (key) => this.requireSession().state.get(key),
        set: (key, value) => this.requireSession().state.set(key, value),
        delete: (key) => this.requireSession().state.delete(key),
      },
      actions: this.createActions(definition.id),
    };
  }

  /**
   * A handle to service `name` collared to `extensionId`'s liveness — the `actions` revocation
   * collar mirrored: liveness is checked at CALL time, including for METHODS stashed off the
   * handle before detach (the returned function re-checks on every invocation), so nothing
   * handed out while live keeps operating afterwards. The inner registry handle decides the
   * probe/shape questions (probes read undefined, field access throws); only functions get
   * the wrapper.
   */
  private serviceHandle<T = unknown>(extensionId: string, name: string): T {
    const services = this.host?.services;
    if (services === undefined) throw new Error(`service "${name}": this host exposes no services`);
    const runtime = this;
    const dead = () => (..._args: unknown[]) => {
      void runtime.warn(extensionId, `service "${name}" call ignored: extension is detached.`);
      throw new ServiceUnavailableError(name, "missing");
    };
    return new Proxy(Object.create(null) as object, {
      get(_target, prop) {
        if (isProbeProperty(prop)) return undefined;
        if (!runtime.live) return dead();
        const inner = (services.handle(name) as Record<string, unknown>)[prop as string];
        if (typeof inner !== "function") return inner;
        return (...args: unknown[]) => {
          if (!runtime.live) return dead()();
          return (inner as (...a: unknown[]) => unknown)(...args);
        };
      },
      // Forward `in` so consumers can probe registration ("route" in handle) through the
      // collar; a detached extension's probe reads false like a dead handle's.
      has: (_target, prop) => {
        if (!runtime.live) return false;
        return Reflect.has(services.handle(name) as object, prop);
      },
    }) as T;
  }

  // ==========================================================================
  // Actions
  // ==========================================================================

  /** viaHost-backed actions promise session handles; when revoked they must reject, not fake. */
  private static readonly PROMISE_ACTIONS: ReadonlySet<string> = new Set([
    "createSession",
    "forkSession",
    "resumeSession",
    "listSessions",
    "waitForIdle",
  ]);

  /**
   * Revocation collar: a detached extension's stashed `actions` must not keep operating the
   * session. Liveness is checked at CALL time (not build time), so closures handed out before
   * the detach die with it. Reads (`hasActiveRun`) pass through — a stale read is harmless,
   * a stale steer/abort is not.
   */
  private revocable(extensionId: string, actions: ExtensionActions): ExtensionActions {
    const runtime = this;
    return new Proxy(actions, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== "function" || runtime.live) return value;
        return (..._args: unknown[]) => {
          void runtime.warn(extensionId, `${String(prop)}() ignored: extension is detached.`);
          if (ExtensionRuntime.PROMISE_ACTIONS.has(String(prop))) {
            return Promise.reject(new Error(`${String(prop)}() unavailable: extension "${extensionId}" is detached`));
          }
          if (prop === "isIdle") return true;
          if (prop === "getAllTools" || prop === "getActiveTools") return [];
          return undefined;
        };
      },
    });
  }

  private createActions(extensionId: string): ExtensionActions {
    const runtime = this;
    return this.revocable(extensionId, {
      steer: (content, options) => runtime.enqueue(extensionId, content, "steering", options?.metadata),
      followUp: (content, options) => runtime.enqueue(extensionId, content, "follow_up", options?.metadata),
      // Written by the engine to the session's audit shard as `extension:<id>:<name>`, and seen
      // by `records()` straight away.
      record: (name, data) => {
        const session = runtime.session;
        if (!session) {
          void runtime.warn(extensionId, `record("${name}") ignored: no open session.`);
          return;
        }
        session.record(name, data);
      },
      abort: (reason) => {
        const controls = runtime.controls();
        if (!controls) {
          void runtime.warn(extensionId, "abort() ignored: session controls unavailable.");
          return;
        }
        controls.abort(reason ?? `aborted by extension "${extensionId}"`);
      },
      compact: (options) => {
        const controls = runtime.controls();
        if (!controls) {
          void runtime.warn(extensionId, "compact() ignored: session controls unavailable.");
          return;
        }
        void controls
          .compact(options?.instruction !== undefined ? { instruction: options.instruction } : {})
          .catch((error: unknown) => runtime.warn(extensionId, `compact() failed: ${messageOf(error)}`));
      },
      getContextUsage: () => runtime.controls()?.getContextBreakdown(),
      setModel: (model) => {
        const controls = runtime.controls();
        if (!controls) {
          void runtime.warn(extensionId, "setModel() ignored: session controls unavailable.");
          return;
        }
        try {
          controls.setModel(model);
        } catch (error) {
          void runtime.warn(extensionId, `setModel() failed: ${messageOf(error)}`);
        }
      },
      setThinkingLevel: (level) => {
        const controls = runtime.controls();
        if (!controls) {
          void runtime.warn(extensionId, "setThinkingLevel() ignored: session controls unavailable.");
          return;
        }
        try {
          controls.setThinking(level);
        } catch (error) {
          void runtime.warn(extensionId, `setThinkingLevel() failed: ${messageOf(error)}`);
        }
      },
      getAllTools: () => runtime.allToolNames,
      getActiveTools: () => {
        const allow = runtime.activeToolNames;
        return allow === null ? runtime.allToolNames : runtime.allToolNames.filter((name) => allow.has(name));
      },
      setActiveTools: (names) => {
        runtime.activeToolNames = names === null ? null : new Set(names);
      },
      get hasActiveRun(): boolean {
        return runtime.run !== undefined;
      },

      // ── Harness reach ──
      createSession: (options) => runtime.viaHost(extensionId, "createSession", (host) => host.createSession(options, extensionId)),
      forkSession: (options) => runtime.viaHost(extensionId, "forkSession", (host) => host.forkSession(options, extensionId)),
      resumeSession: (id) => runtime.viaHost(extensionId, "resumeSession", (host) => host.resumeSession(id, extensionId)),
      listSessions: () => runtime.viaHost(extensionId, "listSessions", (host) => host.listSessions()),
      registerProvider: (provider) => {
        const host = runtime.host;
        if (!host) {
          void runtime.warn(extensionId, "registerProvider() ignored: no harness host.");
          return;
        }
        host.registerProvider(provider);
      },
      unregisterProvider: (id) => {
        const host = runtime.host;
        if (!host) {
          void runtime.warn(extensionId, "unregisterProvider() ignored: no harness host.");
          return;
        }
        host.unregisterProvider(id);
      },
      // No host ⇒ report the session as idle rather than claiming a run we cannot see.
      isIdle: () => runtime.host?.isIdle() ?? runtime.run === undefined,
      waitForIdle: () => runtime.host?.waitForIdle() ?? Promise.resolve(),
    });
  }

  /**
   * Extension-originated prompts ride the `external` steer origin — they ARE an outside source
   * as far as the transcript is concerned, and reusing it keeps the persisted `PromptOrigin`
   * schema untouched. `source` names the extension so a fold can attribute the message.
   */
  private enqueue(extensionId: string, content: SteerContent, channel: SteerChannel, metadata?: Readonly<Record<string, string | number | boolean>>): SteerReceipt | undefined {
    const bus = this.session?.steer;
    if (!bus) {
      void this.warn(extensionId, `${channel === "steering" ? "steer" : "followUp"}() ignored: no steer bus.`);
      return undefined;
    }
    return bus.steer(content, {
      kind: "extension",
      extensionId,
      ...(metadata !== undefined ? { metadata } : {}),
      channel,
    });
  }

  private controls(): SessionControls | undefined {
    return this.run?.controls ?? this.session?.controls;
  }

  /**
   * Host-backed action wrapper. Rejects (rather than silently resolving to something fake) when
   * no host is present — these return values are session handles a caller would go on to use, so
   * a no-op would just move the failure somewhere less obvious.
   */
  private async viaHost<T>(
    extensionId: string,
    action: string,
    body: (host: ExtensionHost) => Promise<T>,
  ): Promise<T> {
    const host = this.host;
    if (!host) {
      await this.warn(extensionId, `${action}() unavailable: this extension runtime has no harness host.`);
      throw new Error(`${action}() requires a harness host`);
    }
    return body(host);
  }

  // ==========================================================================
  // Context assembly + invocation
  // ==========================================================================

  private sessionContext(extensionId: string): ExtensionSessionEventContext {
    const session = this.requireSession();
    const store = session.store;
    return {
      extensionId,
      userId: this.host?.userId,
      sessionId: session.sessionId,
      signal: session.signal,
      environment: session.environment,
      store,
      state: session.state,
      actions: this.createActions(extensionId),
    };
  }

  private eventContext(extensionId: string, origin: Pick<StepHookContext, "address" | "signal">): ExtensionEventContext {
    const session = this.requireSession();
    const store = session.store;
    return {
      extensionId,
      userId: this.host?.userId,
      sessionId: session.sessionId,
      address: origin.address ?? "main",
      signal: origin.signal,
      environment: session.environment,
      store,
      state: session.state,
      actions: this.createActions(extensionId),
    };
  }

  private getHandlers<K extends ExtensionEventName>(name: K): RegisteredHandler<K>[] {
    return (this.handlers.get(name) ?? []) as unknown as RegisteredHandler<K>[];
  }

  private async invoke<K extends ExtensionEventName>(
    name: K,
    registered: RegisteredHandler<K>,
    event: ExtensionEventMap[K],
  ): Promise<ExtensionResultMap[K] | undefined> {
    const budget = registered.timeoutMs ?? (OBSERVE_EVENTS.has(name) ? OBSERVE_TIMEOUT_MS : DECISION_TIMEOUT_MS);
    const timeoutMs = name === "provider.response" ? Math.min(budget, 1_000) : budget;
    // Reaching the deadline also tells the handler to stop, through the `signal` it was given:
    // nobody is waiting for its answer any more.
    const deadline = new AbortController();
    try {
      const handling = Promise.resolve(registered.handler({ ...event, signal: AbortSignal.any([event.signal, deadline.signal]) }));
      return (await withTimeout(handling, timeoutMs, deadline)) as ExtensionResultMap[K];
    } catch (error) {
      await this.warn(registered.extensionId, `${name} handler failed: ${messageOf(error)}`);
      if (!GUARD_EVENTS.has(name)) return undefined;
      return {
        block: true,
        reason: `Blocked: extension "${registered.extensionId}" could not check this call (${messageOf(error)}).`,
      } as ExtensionResultMap[K];
    }
  }

  private async warn(extensionId: string, message: string): Promise<void> {
    const session = this.session;
    if (!session || this.reportingWarning) return;
    this.reportingWarning = true;
    try {
      await session.events.emit({
        type: "warning",
        message: `[extension ${extensionId}] ${message}`,
        address: "main",
        sessionId: session.sessionId,
      });
    } finally {
      this.reportingWarning = false;
    }
  }

  private requireSession(): SessionContext & ExtensionServices {
    if (!this.session) throw new Error("extension runtime is not attached to a session");
    return this.session;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Expand a dependency-free {@link ExtensionToolSpec} into a Tool. Arguments are checked against
 *  the spec's JSON Schema before `execute`; a schema that cannot compile fails at registration. */
function toolFromSpec(spec: ExtensionToolSpec): Tool {
  const parameters = spec.parameters ?? { type: "object", properties: {} };
  // The validator is draft-07, and a schema from `z.toJSONSchema` names draft 2020-12: without
  // this, a perfectly good schema would fail to compile over its own `$schema` tag.
  const { $schema: _dialect, ...validated } = parameters;
  getValidator(validated);
  return {
    schema: { name: spec.name, description: spec.description, parameters, ...(spec.outputSchema !== undefined ? { outputSchema: spec.outputSchema } : {}) },
    resolve(rawArgs) {
      const result = validateValue(validated, rawArgs);
      if (!result.ok) throw new Error(`Invalid arguments for tool "${spec.name}": ${result.error}`);
      return {
        approvalRule: spec.approvalRule ?? spec.name,
        run: async (ctx) => normalizeSpecReturn(await spec.execute(rawArgs, ctx)),
      };
    },
  };
}

function normalizeSpecReturn(value: string | ToolResultContent | ToolResult): ToolResult {
  if (typeof value === "string") return { content: [{ type: "text", text: value }] };
  if (Array.isArray(value)) return { content: value };
  return value;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, cancel?: AbortController): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new Error(`timed out after ${timeoutMs}ms`);
      cancel?.abort(error);
      reject(error);
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
