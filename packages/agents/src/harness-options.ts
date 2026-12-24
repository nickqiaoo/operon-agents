/** What a harness is built from and what opening a session takes. Types, and the check that no
 *  option is silently dropped. */
import type {
  Agent, AutoApprover, Capability, ChatModel, Environment, EnvironmentFactory, EnvironmentMetadata, HarnessConfig, Logger, McpCredentialProvider, McpOAuthService, McpRuntimeOptions, McpServerConfig, McpServersHandle, ModelManager, PermissionMode, PermissionRule, PluginManager, ResolvedAgentProfile, SessionConfig, SessionPolicy, SessionRepository, SkillRegistry, SubagentEnvironmentAccess, SubagentExecutor, SubagentProvider, TelemetryService, Tool, TracingProcessor,
} from "operon-agents-core";
import type { DeepReadonly } from "./deep-freeze.ts";
import { HarnessConfigError } from "./errors.ts";
import type { ExtensionDefinition, ExtensionSettingsStore, ServiceOptions } from "./extensions/index.ts";
import type { HarnessSession } from "./harness-session.ts";

/**
 * What a session may do without asking. `mode` picks the baseline, `rules` allow or deny specific
 * tools on top of it, and `autoApprover` is the judge the `auto` mode consults.
 */
export interface HarnessPermissionOptions {
  readonly mode?: PermissionMode;
  readonly rules?: readonly PermissionRule[];
  readonly autoApprover?: AutoApprover;
}

/**
 * The live objects one open of a session runs on — what cannot be written down. Never stored: a
 * later open provides them again, directly or through `resolveBindings`. An object given here wins
 * over the same thing named in the session's configuration (`agent`, `model`, `tools`).
 */
export interface SessionBindings<TContext = unknown> {
  /** Host application context for this session's runs. Absent, the harness's own applies. */
  readonly context?: TContext;
  /** Where this session's tools execute. The session only operates it; see `release`. */
  readonly environment?: Environment | EnvironmentFactory;
  /**
   * Name of `environment` among the session's environments. Defaults to `"main"`; only matters
   * with `additionalEnvironments`.
   */
  readonly environmentName?: string;
  /**
   * More places this session's tools can run, by name — other SSH machines, other sandboxes.
   * With one or more, file and shell tools (and `Agent`) take an optional `target` naming where
   * a call runs; without it a call runs on `environment`, as always. The system prompt lists
   * each environment with its OS, shell, working directory and `description`.
   *
   * The first open that brings them DECLARES them, and the session keeps that declaration: later
   * opens only hand in the live instances, by name. One left out this time (or whose factory
   * fails) is just not connected — its calls are refused, the model is told, and the prompt and
   * tool schemas stay as they were, so the cached prefix holds. A name the session never declared
   * is refused; change the declaration with `HarnessSession.updateEnvironments`. Give one a
   * `release` (see {@link SessionEnvironmentBinding}) and the session hands it back when it is
   * removed or the session closes; bindings-level `release` stays for the root environment.
   */
  readonly additionalEnvironments?: Readonly<Record<string, Environment | EnvironmentFactory | SessionEnvironmentBinding>>;
  /**
   * What a subagent sent to another environment may reach, unless that environment says
   * otherwise: `inherit` (default) or `home-only`. Part of the declaration — read on the first
   * open that declares environments.
   */
  readonly subagentEnvironmentAccess?: SubagentEnvironmentAccess;
  /** Where this session's http MCP servers get their credentials, asked on every connect. */
  readonly mcpCredentials?: McpCredentialProvider;
  readonly mcpRuntime?: McpRuntimeOptions;
  /** A complete agent, instead of one named in the configuration or the default. */
  readonly agent?: Agent<TContext>;
  /** A built model — how one session gets its own API key. */
  readonly model?: ChatModel;
  /** Concrete tools for this session's default agent, instead of names from the registry. */
  readonly tools?: readonly Tool[];
  /**
   * Tools the session's default agent gets on top of the ones its profile picks — the host's own
   * actions, run in process. They are the root agent's own tools: offered directly (never deferred
   * behind SearchTool or hidden in a Code Mode catalog), and not handed to its subagents. A name
   * the profile already uses is an error. `disabledTools` still applies to them.
   */
  readonly extraTools?: readonly Tool[];
  readonly subagentProvider?: SubagentProvider<TContext>;
  /** A session-scoped dispatcher. false withholds delegation entirely. */
  readonly subagentExecutor?: SubagentExecutor | false;
  readonly extraSubagentProfiles?: Record<string, ResolvedAgentProfile>;
  /**
   * Give back what these bindings acquired. Called exactly once: when the session closes, or when
   * its open fails after the bindings were handed over. What "give back" means — destroy a
   * sandbox, return it to a pool, drop a reference — is the provider's. Absent, nothing is done.
   */
  release?(): void | Promise<void>;
}

/** One additional environment of a session, with what the model is told it is for. */
export interface SessionEnvironmentBinding {
  readonly environment: Environment | EnvironmentFactory;
  /** What it is for — shown to the model next to its OS, shell and working directory. */
  readonly description?: string;
  /** Workspace identity: give two names the same one when they reach the same workspace. */
  readonly identity?: string;
  /** `home-only`: a subagent sent here reaches only this environment. */
  readonly subagentAccess?: SubagentEnvironmentAccess;
  /**
   * The host's notes on this environment (which saved machine the name stands for, say). Kept
   * with the declaration and returned by `Harness.readEnvironmentDeclaration`; never shown to the
   * model. Read only when the environment is declared.
   */
  readonly metadata?: EnvironmentMetadata;
  /**
   * Give back what this open's instance acquired. Called once per instance: when
   * `updateEnvironments` removes it, when the session closes, or when the open fails.
   */
  readonly release?: (environment: Environment) => void | Promise<void>;
}

/** The kinds of live object a session can depend on being provided again. Additional
 *  environments are not among them: the session keeps their declaration, and one not handed in
 *  is just not connected for that open. */
export type SessionBindingKey = "environment" | "mcpCredentials" | "mcpRuntime" | "agent" | "model" | "tools" | "extraTools" | "subagentProvider" | "subagentExecutor";
/**
 * A change to a session's declared environments (`HarnessSession.updateEnvironments`): `add` in
 * the bindings' own shape, `remove` by name, `update` a description or subagent access (`null`
 * clears it), and the session-wide subagent default.
 */
export interface HarnessEnvironmentChange {
  readonly add?: Readonly<Record<string, Environment | EnvironmentFactory | SessionEnvironmentBinding>>;
  readonly remove?: readonly string[];
  readonly update?: Readonly<Record<string, { readonly description?: string | null; readonly subagentAccess?: SubagentEnvironmentAccess | null }>>;
  readonly subagentAccess?: SubagentEnvironmentAccess | null;
}

export type SessionOperation = "create" | "restore" | "fork";

/** Who asked for a session to be opened: the host's own code, an extension, or a remote client. */
export type SessionOrigin = { readonly kind: "host" } | { readonly kind: "extension"; readonly extensionId: string } | { readonly kind: "remote" };

/** The session being opened, as its durable record names it. */
export interface SessionIdentity {
  readonly id: string;
  readonly workDir: string;
  /** Stable, opaque ID supplied by the host. The framework only compares IDs for equality.
   * Pass a team ID to isolate sessions by team. */
  readonly userId?: string;
  readonly title?: string;
}

/** The identity and effective configuration of the session being assembled. */
export interface ResolveBindingsRequest extends SessionOpenInfo {
  readonly session: SessionIdentity;
  /** Read-only snapshot after applying defaults, stored settings and this open's configuration. */
  readonly config: DeepReadonly<SessionConfig>;
  /** Aborted when the harness closes. */
  readonly signal: AbortSignal;
}

export interface SessionOpenInfo {
  readonly operation: SessionOperation;
  readonly origin: SessionOrigin;
  /** The source of a fork or the session an extension is creating this one from. */
  readonly source?: { readonly id: string; readonly workDir: string; readonly userId?: string };
}

export type SessionOpenedListener<TContext = unknown> = (
  session: HarnessSession<TContext>,
  info: SessionOpenInfo,
) => void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>;

/**
 * The process-lived objects a harness is built on — what `HarnessOptions.infrastructure` returns.
 * Each one is optional; what is absent simply has no provider, and the harness falls back to
 * its own default (an in-memory repository, a silent logger, a `LocalEnvironment` per session).
 */
export interface HarnessInfrastructure {
  readonly logger?: Logger;
  readonly sessionRepository?: SessionRepository;
  /** Cache reads of local instruction files for the default execution environment only. */
  readonly readLocalInstruction?: (path: string, read: () => Promise<string>) => Promise<string>;
  /** The default environment for sessions that bring none: an instance shared by all of them, or
   *  a factory called once per session. */
  readonly environment?: Environment | EnvironmentFactory;
  readonly tracing?: TracingProcessor;
  readonly pluginManager?: PluginManager;
  /** One set of MCP connections for every session in this process. */
  readonly mcpServers?: McpServersHandle;
  /** The configurations `mcpServers` was built from, by name. With them a session whose
   *  configuration names the very same server views the shared connection; without them a session
   *  that names its servers connects its own. */
  readonly mcpServerConfigs?: Readonly<Record<string, McpServerConfig>>;
  /** One skill scan for every session in this process. */
  readonly skillRegistry?: SkillRegistry;
  readonly oauthService?: McpOAuthService;
  /**
   * Tears down whatever this bag opened — the MCP connections, a pool, a log handle. Called by
   * `harness.close()` after every session is closed. Without it, anything the preset connected
   * outlives the harness that asked for it.
   */
  close?(): void | Promise<void>;
}

export interface HarnessOptions<TContext = unknown> {
  /** Standalone server opt-in. Managed workers supply their own dispatcher. */
  readonly localTasks?: { readonly maxRunningTasks: number };
  readonly context?: TContext;
  readonly extraSubagentProfiles?: Record<string, ResolvedAgentProfile>;
  /**
   * The harness's serializable configuration: the defaults every session starts from, the policy no
   * session can override, and the process-level settings. The same object a `config.toml` loads
   * into (`loadHarnessConfig`), so configuration built in code, read from a file or fetched from a
   * database takes one path. `config.defaults.model` is what a session with no model of its own
   * runs on: a `provider/model` id looked up in {@link modelManager}.
   */
  readonly config?: HarnessConfig;
  /**
   * The code a session's configuration refers to by name: `tools` (keyed by their schema name;
   * defaults to `filesystemTools()` plus `askUserQuestionTool`) and `agents`.
   */
  readonly registry?: {
    readonly tools?: readonly Tool[];
    readonly agents?: Readonly<Record<string, Agent<TContext>>>;
  };
  /**
   * Supplies live dependencies once per create, cold restore or fork, before capabilities are
   * built. Attaching to a loaded session skips this step. Returned keys override the caller's
   * bindings. Each distinct release callback runs once on cleanup. Throwing refuses the open.
   * Opening the same session inside this callback would wait on itself.
   */
  readonly resolveBindings?: (request: ResolveBindingsRequest) => SessionBindings<TContext> | void | Promise<SessionBindings<TContext> | void>;
  /** The judge the `auto` permission mode consults, for every session of this harness. */
  readonly autoApprover?: AutoApprover;
  /**
   * The one model manager this harness runs on: what every string model id resolves against.
   * Defaults to a fresh `createModelManager()`. Pass one only for what cannot be changed later,
   * such as a custom credential store. Add providers in place: `harness.modelManager.register()` for
   * plain configuration, `harness.modelManager.models.setProvider()` for one built with `createProvider`.
   */
  readonly modelManager?: ModelManager;
  /**
   * The process-lived infrastructure this harness runs on, built once. Everything a session needs
   * that is NOT per-session lives here: the repository (disk locally, Pg/Redis on a server;
   * in-memory when absent), the logger, the default environment, one set of MCP connections, one
   * skill scan. Runs before the by-value extensions' `harness` halves, so they can consume what it
   * returns.
   *
   * There is no tier between this and a session: a shared object is shared by the WHOLE process, or
   * it is built per session. (MCP connections can also be shared per directory, by a pool the host
   * passes to `defaultCapabilities` — see `workspaceMcp`.)
   */
  readonly infrastructure?: () => HarnessInfrastructure | Promise<HarnessInfrastructure>;
  /**
   * Session-tier composition: called once per session being opened. Return its capabilities.
   * Defaults to `defaultCapabilities(ctx)`. Always called fresh per session, so per-session state
   * (goal/plan/todo/background/skills/mcp) is isolated by construction.
   */
  readonly sessionCapabilities?: (ctx: SessionCapabilityContext) => readonly Capability[] | Promise<readonly Capability[]>;
  /**
   * Product telemetry (docs/telemetry.md). Process-lifetime: create ONE service, attach the
   * appenders once, pass the same instance to every harness. Absent = nothing is counted.
   * The harness never shuts it down; the product does, before exit.
   */
  readonly telemetry?: TelemetryService;
  /**
   * Process-level shared services BY NAME, registered into the harness scope at construction
   * (extension services are the one string-keyed corner: an extension is loaded by its id and
   * names what it consumes in `uses`). An extension receives one as `ctx.services[name]` -- a
   * stable handle that resolves the current provider on every call, which is what makes a
   * host-side `harness.services.replace()` land without touching any session. A plain value
   * registers as-is (not replaceable); wrap it as `{ instance, replaceable, dispose }` to opt
   * into hot swapping. Design: docs/architecture.md §5.5.
   */
  readonly services?: Record<string, unknown | ({ readonly instance: unknown } & ServiceOptions)>;
  /**
   * Opt-in to FILE extensions, both tiers, from this directory (one folder per extension).
   * The single explicit switch: without it no file-extension machinery exists ("default
   * closed"); with it, `harness.extensions` loads/reloads/unloads them — each load being the
   * manual approval. Extensions with a `harness` half publish process-level services and may
   * embed a session half; see docs/architecture.md §5.4-5.5. (Unrelated to
   * `pluginManager`, the Codex-compatible skill/MCP plugin system.)
   */
  readonly extensionDir?: string;
  /**
   * Root of the per-extension data folders handed to `harness` halves as `host.dataDir`
   * (`<root>/<id>`). Defaults to `<extensionDir>/.data` when `extensionDir` is set; by value
   * only, set it to give `harness` halves a place for their files (absent ⇒ `dataDir` is
   * `undefined`). Kept outside the code folders so an update never touches state.
   */
  readonly extensionDataDir?: string;
  /**
   * Where file extensions' settings values are kept (`harness.extensions.setSettings`, read as
   * `host.settings`). Defaults to one JSON file per extension in `<extensionDir>/.settings` — apart
   * from the extensions' own data folders, so an extension cannot rewrite its settings past
   * validation. Replace it to keep settings in the host's own store. Only with `extensionDir`.
   */
  readonly extensionSettings?: ExtensionSettingsStore;
  /**
   * Programmatic runtime extensions, registered once here — the by-value twin of `extensionDir`.
   * Every definition's `session` runs in every session; a session varies that with
   * `config.extensions` (a value configures, `false` skips). A definition with a
   * `harness` half has it run here, once, and the result registered as a service under its `id`
   * before any session opens; `harness.close()` unregisters (and disposes) those services.
   * Each definition's `uses` is checked at this point, in order — a consumer comes after its
   * provider (or after `services`). Synchronous `harness`s finish before `createHarness`
   * returns; an async one makes sessions wait for it, so `harness` must not open a session of
   * its own. Intentionally independent from Codex-compatible plugins (`pluginManager`): those
   * are skills/MCP/hooks metadata, extensions are trusted host code.
   */
  readonly extensions?: readonly ExtensionDefinition[];
}

/**
 * What a capability factory is told about the session it is building for: the configuration the
 * session runs on (its own over the harness defaults), the live objects of this open, and the
 * policy no session overrides. `defaultCapabilities(ctx)` builds the standard bundle from exactly
 * this; a custom factory that builds its own is responsible for honouring it — above all
 * `policy.strictIsolation`, and a `bindings.environment` the harness-shared parts do not describe.
 */
export interface SessionCapabilityContext {
  readonly sessionId: string;
  readonly workDir: string;
  readonly userId?: string;
  /** The configuration this session runs on: its own over the harness defaults. MCP, skills and
   *  hooks are built from this — `config.mcp.servers` is the complete set the session sees. */
  readonly config: DeepReadonly<SessionConfig>;
  readonly shared: HarnessInfrastructure;
  /** The live objects this open runs on. */
  readonly bindings: SessionBindings<any>;
  /** What the harness does not let a session override. */
  readonly policy: DeepReadonly<SessionPolicy>;
  /** Local background work this session may run; absent where the harness did not opt in. */
  readonly localTasks?: { readonly maxRunningTasks: number };
}

/**
 * What every way of opening a session takes. One harness serves sessions that differ in model,
 * tools, MCP servers or permission: none of that needs a harness of its own.
 */
interface OpenSessionOptionsBase<TContext = unknown> {
  /** This session's own configuration, laid over the harness defaults field by field. Stored with
   *  the session, so a later `sessions.resume(id)` needs none of it again. */
  readonly config?: SessionConfig;
  /** The live objects this open runs on — never stored; see {@link SessionBindings}. */
  readonly bindings?: SessionBindings<TContext>;
  /** Who is asking, as `resolveBindings` and `sessions.onOpened` are told. Defaults to the host; a
   *  server opening a session for a remote client says `{ kind: "remote" }`. */
  readonly origin?: SessionOrigin;
}

export interface CreateSessionOptions<TContext = unknown> extends OpenSessionOptionsBase<TContext> {
  readonly id?: string;
  readonly workDir?: string;
  /** Partition this session by user ID — see {@link CreateSessionInput.userId}. */
  readonly userId?: string;
  readonly title?: string;
}

export interface ResumeSessionOptions<TContext = unknown> extends Omit<OpenSessionOptionsBase<TContext>, "config"> {
  /** Replace the stored setup on a cold open. Omitted runtime model, thinking and mode survive. */
  readonly replaceConfig?: SessionConfig;
}

export interface ForkSessionOptions<TContext = unknown> extends OpenSessionOptionsBase<TContext> {
  readonly id?: string;
  /** Defaults to the source session's user ID. */
  readonly userId?: string;
  readonly title?: string;
}

/** Every key `createHarness` takes. */
const HARNESS_OPTION_KEYS: ReadonlySet<string> = new Set([
  "localTasks", "config", "registry", "resolveBindings", "context", "autoApprover", "modelManager", "infrastructure",
  "sessionCapabilities", "telemetry", "services", "extensions", "extensionDir", "extensionDataDir", "extensionSettings", "extraSubagentProfiles",
]);

/** Where each option `createHarness` used to take flat lives now. */
const MOVED_HARNESS_OPTIONS: Readonly<Record<string, string>> = {
  model: "config.defaults.model (a ChatModel object: bindings.model on the session)",
  modelSettings: "config.defaults.modelSettings",
  appendSystemPrompt: "config.defaults.appendSystemPrompt",
  agent: "registry.agents + config.defaults.agent (an Agent object for one session: bindings.agent)",
  tools: "registry.tools (+ config.defaults.tools to name a subset)",
  permission: "config.defaults.permission (the judge: autoApprover)",
  maxTurns: "config.defaults.limits.maxTurns",
  maxStepsPerTurn: "config.defaults.limits.maxStepsPerTurn",
  mcpServers: "config.defaults.mcp.servers",
  mcpCredentials: "bindings.mcpCredentials on the session, or resolveBindings",
  environment: "infrastructure().environment, or bindings.environment on the session",
  extensionParams: "config.defaults.extensions",
  subagentProvider: "config.defaults.subagents = false, or bindings.subagentProvider on the session",
  workflowTool: "config.defaults.subagents.workflowTool",
  maxConcurrentSubagents: "config.defaults.subagents.maxConcurrent",
  strictIsolation: "config.policy.strictIsolation",
  eventPublication: "config.eventPublication",
  workDir: "config.workDir",
  sessionHost: "resolveBindings + harness.sessions.onOpened",
  resolveSession: "resolveBindings (return SessionBindings directly and pass config when opening the session)",
};

/**
 * An option this harness does not know is an error, never silently dropped: a `permission` or a
 * `strictIsolation` that quietly stops applying is a boundary that quietly stops existing.
 */
export function assertHarnessOptions(options: object): void {
  const unknown = Object.keys(options).filter((key) => !HARNESS_OPTION_KEYS.has(key) && (options as Record<string, unknown>)[key] !== undefined);
  if (unknown.length === 0) return;
  const described = unknown.map((key) => (MOVED_HARNESS_OPTIONS[key] !== undefined ? `\`${key}\` (now ${MOVED_HARNESS_OPTIONS[key]})` : `\`${key}\``));
  throw new HarnessConfigError(`createHarness got unknown option${unknown.length > 1 ? "s" : ""} ${described.join(", ")}`);
}
