/**
 * Mode 2 — batteries-included, in-process Harness facade.
 *
 * Wraps the `operon-agents-core` engine into the kind of ergonomic interface a CLI
 * backend wants: `createHarness()` manages sessions, and each session exposes
 * `prompt()/steer()/followUp()/cancel()/onEvent()/setApprovalHandler()` plus the full
 * control plane (goals, plan mode, compaction, skills, plugins, …) delegated to
 * the core `Session`.
 *
 * It is a pure composition of core primitives — no new engine behavior. The low-level
 * primitives for the "assemble it yourself / stateless server" path are exported from
 * `operon-agents` too.
 */
import { join } from "node:path";
import {
  MemorySessionRepository, NullEnvironment, Runner, SESSION_ENVIRONMENTS_KEY, SessionPolicySchema, createModelManager,
  declarationOf, envLogger, noopLogger, parseEnvironmentDeclaration,
  type Capability, type EnvironmentDeclaration, type HarnessConfig, type Logger, type ModelManager,
  type OpenSessionOptions, type SessionConfig, type SessionHandle, type SessionPolicy, type SessionRepository,
} from "operon-agents-core";
import { deepFreeze, type DeepReadonly } from "./deep-freeze.ts";
import { defaultCapabilities } from "./default-capabilities.ts";
import { HarnessConfigError } from "./errors.ts";
import { ExtensionSessions } from "./extension-sessions.ts";
import {
  HarnessExtensionManager, ServiceRegistry, createFileSettingsStore, extensionsCapability,
  type ExtensionDefinition, type ExtensionHostBridge, type ServiceOptions,
} from "./extensions/index.ts";
import {
  assertHarnessOptions, type HarnessInfrastructure, type HarnessOptions, type SessionCapabilityContext, type SessionOperation,
} from "./harness-options.ts";
import type { HarnessSession } from "./harness-session.ts";
import { LEASE_HOST, type LeaseHost } from "./lease-host.ts";
import { ReshapeBarrier } from "./reshape-barrier.ts";
import { SessionAgents, assertNoDefaultAgentOptions } from "./session-agents.ts";
import { assembleSession } from "./session-assembler.ts";
import { SessionManager, SessionRegistry } from "./session-manager.ts";
import { validConfig, type AssembleArgs } from "./session-setup.ts";
import { ValueExtensions, type ReplaceExtensionOptions } from "./value-extensions.ts";

export * from "./errors.ts";
export type {
  CreateSessionOptions, ForkSessionOptions, HarnessEnvironmentChange, HarnessInfrastructure, HarnessOptions,
  HarnessPermissionOptions, ResolveBindingsRequest, ResumeSessionOptions, SessionBindingKey, SessionBindings,
  SessionCapabilityContext, SessionEnvironmentBinding, SessionIdentity, SessionOpenInfo, SessionOpenedListener,
  SessionOperation, SessionOrigin,
} from "./harness-options.ts";
export { defaultCapabilities, type DefaultCapabilitiesOptions } from "./default-capabilities.ts";
export { isolatedFromProcess, type SessionMcpSources } from "./session-mcp.ts";
export type { ReplaceExtensionOptions } from "./value-extensions.ts";
export { HarnessSession, type ApprovalHandler, type QuestionHandler, type CommandInfo, type HarnessSessionState, type HarnessSessionStatus } from "./harness-session.ts";

/** Manages a fleet of in-process sessions over a shared engine config. */
export class Harness<TContext = unknown> {
  /** The one model manager of this harness. Edit its providers in place; it is never swapped. */
  readonly modelManager: ModelManager;
  readonly sessions: SessionManager<TContext>;
  /** Process-level extension services by name. The host replaces providers here
   *  (`services.replace`); sessions only ever see handles (`ctx.shared`, `ctx.services`). */
  readonly services = new ServiceRegistry();
  /** File-extension manager (both tiers) — present only when the host opted in with
   *  `extensionDir`. NOT the Codex-compatible skill/MCP plugin system (`pluginManager`). */
  readonly extensions: HarnessExtensionManager | undefined;
  /** @internal What a worker owning sessions by lease uses; see `leaseHost`. */
  readonly [LEASE_HOST]: LeaseHost<TContext>;

  private readonly options: HarnessOptions<TContext>;
  /** What every session starts from: `config.defaults`, validated. */
  private readonly defaultConfig: SessionConfig;
  private readonly sessionPolicy: SessionPolicy;
  private readonly runner: Runner<TContext>;
  private readonly agents: SessionAgents<TContext>;
  private readonly registry: SessionRegistry<TContext>;
  private readonly barrier: ReshapeBarrier<HarnessSession<TContext>>;
  private readonly extensionSessions: ExtensionSessions<TContext>;
  private readonly valueExtensions: ValueExtensions;
  /** The process-lived objects this harness runs on (`HarnessOptions.infrastructure`). */
  private infrastructure: HarnessInfrastructure = {};
  /** Settles once `infrastructure` and every by-value `harness` half are up. Sessions open after it. */
  private readonly started: Promise<void>;
  /** Aborted when the harness closes; what `resolveBindings` receives as its signal. */
  private readonly abortController = new AbortController();
  private closing: Promise<void> | undefined;
  /** The fallbacks, built once so two opens share one in-memory store. */
  private memoryRepository: MemorySessionRepository | undefined;
  private defaultLogger: Logger | undefined;

  constructor(options: HarnessOptions<TContext>) {
    assertHarnessOptions(options);
    this.options = options;
    const defaults = validConfig(options.config?.defaults, "createHarness({ config.defaults })");
    if (defaults.agent !== undefined) {
      assertNoDefaultAgentOptions({
        modelSettings: defaults.modelSettings, tools: defaults.tools, appendSystemPrompt: defaults.appendSystemPrompt,
        maxStepsPerTurn: defaults.limits?.maxStepsPerTurn,
      }, "the harness");
    }
    this.defaultConfig = deepFreeze(defaults);
    this.sessionPolicy = deepFreeze(validPolicy(options.config?.policy));

    this.modelManager = options.modelManager ?? createModelManager();
    const resolveModel = (id: string) => this.modelManager.resolve(id);
    this.runner = new Runner<TContext>({ resolveModel, maxTurns: defaults.limits?.maxTurns, maxStepsPerTurn: defaults.limits?.maxStepsPerTurn });
    this.agents = new SessionAgents(options, this.defaultConfig, this.sessionPolicy, resolveModel);
    this.registry = new SessionRegistry({
      signal: this.abortController.signal,
      workDir: options.config?.workDir,
      requireOwnerKey: this.sessionPolicy.requireOwnerKey,
      repository: () => this.repository(),
      logger: () => this.logger,
      assemble: (args) => this.assemble(args),
    });
    this.sessions = new SessionManager<TContext>(this.registry);
    this.barrier = new ReshapeBarrier(() => this.registry.active);
    this.extensionSessions = new ExtensionSessions({ registry: this.registry, sessions: this.sessions, services: this.services, modelManager: this.modelManager });
    this[LEASE_HOST] = this.leaseHost();

    const dataRoot = options.extensionDataDir ?? (options.extensionDir !== undefined ? join(options.extensionDir, ".data") : undefined);
    const bridge = this.extensionBridge();
    this.valueExtensions = new ValueExtensions(options.extensions ?? [], bridge, dataRoot);
    this.extensions = options.extensionDir === undefined ? undefined : new HarnessExtensionManager({
      directory: options.extensionDir,
      dataDir: dataRoot!,
      settings: options.extensionSettings ?? createFileSettingsStore(join(options.extensionDir, ".settings")),
      bridge,
    });
    for (const [name, value] of Object.entries(options.services ?? {})) {
      // A plain object carrying an `instance` key is read as a registration descriptor;
      // anything else registers as the service itself (methods-only, not replaceable).
      if (isServiceDescriptor(value)) {
        const { instance, ...serviceOptions } = value;
        this.services.register(name, instance, serviceOptions);
      } else {
        this.services.register(name, value);
      }
    }
    // The host's own parts come first (extension `harness` halves may consume them). A synchronous
    // hook keeps the whole chain synchronous, so a synchronous extension's service exists the
    // moment `createHarness` returns.
    const start = (parts: HarnessInfrastructure | undefined): Promise<void> => {
      this.infrastructure = parts ?? {};
      return this.valueExtensions.start();
    };
    const parts = options.infrastructure?.();
    this.started = parts instanceof Promise ? parts.then(start) : start(parts);
    // Surfaced by `ready()` and to whoever opens a session; never an unhandled rejection on its own.
    this.started.catch(() => undefined);
  }

  /**
   * Settles once `infrastructure` and every by-value extension's service are up, and rejects with
   * what failed. Opening a session waits for the same thing: await this to fail at startup rather
   * than on the first session.
   */
  ready(): Promise<void> {
    return this.started;
  }

  /** What this harness was configured with, validated and defaulted. */
  get config(): DeepReadonly<HarnessConfig> {
    return { ...this.options.config, defaults: this.defaultConfig, policy: this.sessionPolicy };
  }

  /** What every session starts from. */
  get defaults(): DeepReadonly<SessionConfig> {
    return this.defaultConfig;
  }

  /** What no session's configuration can override. */
  get policy(): DeepReadonly<SessionPolicy> {
    return this.sessionPolicy;
  }

  /** Read a session's durable handle without constructing a Session, opening capabilities,
   *  reconciling background tasks, or subscribing Projection. Intended for read-only servers.
   *  Soft-deleted sessions resolve only with `{ includeDeleted: true }` — audit/purge tooling. */
  async inspectSession(id: string, options?: OpenSessionOptions): Promise<SessionHandle | undefined> {
    return (await this.repository()).open(id, options);
  }

  /**
   * The environments a session declares beyond its root — names, descriptions and the host's
   * `metadata` — without opening it. `undefined` for a single-environment session or an unknown id.
   */
  async readEnvironmentDeclaration(id: string): Promise<EnvironmentDeclaration | undefined> {
    const live = this.sessions.get(id);
    if (live !== undefined) {
      const table = live.core.environments;
      return table.size > 1 ? declarationOf(table) : undefined;
    }
    const handle = await this.inspectSession(id);
    // Not closed, as in `sessions.messages`: a read holds nothing.
    return handle === undefined ? undefined : parseEnvironmentDeclaration(await handle.store.getState(SESSION_ENVIRONMENTS_KEY));
  }

  /**
   * Replace by-value extensions with new versions, as one coordinated act — the by-value twin of
   * `harness.extensions.reload()` (docs/architecture.md §5.5). Every session holding
   * one of them rendezvous at its run boundary (in-flight runs finish untouched — nothing is
   * aborted); in that global quiet moment the old halves detach, each `harness` half re-runs and
   * its service is swapped, and the new halves attach; then everyone resumes. Sessions born from
   * the quiet moment on are born with the new definitions. On rendezvous timeout NOTHING changes:
   * the barrier lifts, `BarrierTimeout` names the stuck sessions, and the caller retries later
   * (or closes the straggler).
   *
   * Pass EVERY definition a shape change affects in ONE call — the provider and the consumers
   * written against it — so they cross the barrier together; a consumer left out resumes against
   * the new shape running old code, which is the skew this whole mechanism exists to prevent.
   *
   * `services` swaps HOST-registered services (`createHarness({ services })`) in the same quiet
   * moment, for when the shape that changed is the host's rather than an extension's. Those obey
   * their `replaceable` flag; an extension's own `harness` service swaps unconditionally, since
   * its owner is being replaced along with it.
   *
   * Implementation-only swaps need none of this — `harness.services.replace` (layer 1) lands on
   * the next call and touches no session at all.
   */
  async replaceExtension(next: ExtensionDefinition | readonly ExtensionDefinition[], options: ReplaceExtensionOptions = {}): Promise<void> {
    const definitions = Array.isArray(next) ? next as readonly ExtensionDefinition[] : [next as ExtensionDefinition];
    await this.valueExtensions.replace([...definitions], options, this.started);
  }

  /** Close every open session, then the by-value extensions' services (newest first, each drained
   *  and disposed), then what `infrastructure` opened. */
  close(): Promise<void> {
    if (this.closing !== undefined) return this.closing;
    this.closing = this.runClose();
    // No abort listener can re-enter before all live handles have stopped
    // accepting runs and the shared close promise is visible.
    this.abortController.abort();
    return this.closing;
  }

  private async runClose(): Promise<void> {
    await this.registry.shutdown();
    await this.started.catch(() => undefined);
    await this.valueExtensions.close(this.logger);
    // Last: every session is closed by now, so nothing is still reading the shared objects.
    try {
      await this.infrastructure.close?.();
    } catch (error) {
      this.logger.log("warn", "harness parts close failed", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** The session repository, once the `infrastructure` hook has had its say. */
  private async repository(): Promise<SessionRepository> {
    await this.started;
    return this.infrastructure.sessionRepository ?? (this.memoryRepository ??= new MemorySessionRepository());
  }

  /** The harness logger: the preset's, else the `AGENTS_LOG` env logger, else silent. */
  private get logger(): Logger {
    return this.infrastructure.logger ?? (this.defaultLogger ??= envLogger() ?? noopLogger);
  }

  private assemble(args: AssembleArgs<TContext>): Promise<HarnessSession<TContext>> {
    return assembleSession(args, {
      options: this.options, defaults: this.defaultConfig, policy: this.sessionPolicy, infrastructure: this.infrastructure,
      signal: this.abortController.signal, logger: this.logger, agents: this.agents, runner: this.runner, registry: this.registry,
      definitions: () => this.definitions(),
      capabilities: (ctx, operation) => this.capabilities(ctx, operation),
      onBuilt: (session) => this.barrier.join(session),
    });
  }

  /** Every definition this harness mounts: by value, then from files. */
  private definitions(): readonly ExtensionDefinition[] {
    return [...this.valueExtensions.definitions(), ...(this.extensions?.sessionDefinitions() ?? [])];
  }

  /** One session's capabilities, built fresh every time: its extensions, then the bundle. */
  private async capabilities(ctx: SessionCapabilityContext, operation: SessionOperation): Promise<readonly Capability[]> {
    const base = await (this.options.sessionCapabilities ?? defaultCapabilities)(ctx);
    const extensions = this.definitions();
    // An extension is mounted under its id, so one named like a capability the session already
    // has would displace it — refused by name rather than resolved by order.
    const taken = new Set(["extensions", ...base.map((capability) => capability.name)]);
    const clash = extensions.find((definition) => taken.has(definition.id));
    if (clash !== undefined) {
      throw new HarnessConfigError(`extension "${clash.id}" has the name of one of this session's capabilities; give it another id`);
    }
    // Extension transforms precede plan review. User hooks see the resolved arguments.
    return [...extensionsCapability(extensions, {
      host: this.extensionSessions.hostFor(ctx.sessionId, ctx.ownerKey),
      startReason: operation === "create" ? "open" : operation === "restore" ? "resume" : "fork",
      params: ctx.config.extensions,
    }), ...base];
  }

  /** The harness as its extensions' `harness` halves reach it, by value and from files alike. */
  private extensionBridge(): ExtensionHostBridge {
    return {
      services: this.services,
      createSession: (options, extensionId) => this.extensionSessions.create(options, extensionId),
      resumeSession: (id, extensionId) => this.sessions.resume(id, { origin: { kind: "extension", extensionId } }),
      readSessionMessages: (id, page) => this.sessions.messages(id, page),
      onSessionDeleted: (listener) => this.registry.onDeleted(listener),
      sessionState: (id) => this.registry.state(id),
      sessions: () => [...this.registry.active.values()],
      withBarrier: (extensionIds, timeoutMs, fn) => this.barrier.run(extensionIds, timeoutMs, fn),
      warn: (message) => console.warn(`[extensions] ${message}`),
    };
  }

  private leaseHost(): LeaseHost<TContext> {
    const fileless = () => this.infrastructure.environment instanceof NullEnvironment;
    return {
      open: (lease, options) => this.registry.openLeased(lease, options),
      sharedParts: async () => {
        await this.started;
        return (["mcpServers", "oauthService", "skillRegistry"] as const).filter((part) => this.infrastructure[part] !== undefined);
      },
      get fileless() { return fileless(); },
      distributed: async () => (await this.repository()).distributed === true,
    };
  }
}

function validPolicy(given: unknown): SessionPolicy {
  const policy = SessionPolicySchema.safeParse(given ?? {});
  if (policy.success) return structuredClone(policy.data);
  throw new HarnessConfigError(`createHarness({ config.policy }) is invalid: ${policy.error.issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`).join("; ")}`);
}

function isServiceDescriptor(value: unknown): value is { instance: unknown } & ServiceOptions {
  return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype && "instance" in value;
}

export function createHarness<TContext = unknown>(
  options: HarnessOptions<TContext>,
): Harness<TContext> {
  return new Harness<TContext>(options);
}
