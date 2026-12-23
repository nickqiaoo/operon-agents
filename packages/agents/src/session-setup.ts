/** What one open of a session runs on, settled before anything is connected: its configuration
 *  (given, stored and defaulted), its live bindings, and the durable settings to write once open. */
import { isDeepStrictEqual } from "node:util";
import {
  appendAudit, DEFAULT_ADDRESS, inlineMcpSecretPaths, invalidEnvironmentName, NullEnvironment, parseSessionConfig,
  resolveSessionConfig, sessionPolicyViolation, SESSION_MODEL_KEY, SESSION_PERMISSION_KEY, SESSION_THINKING_KEY,
  type ChatModel, type Environment, type EnvironmentFactory, type Logger, type SessionConfig, type SessionEnvironmentInput,
  type SessionLease, type SessionPolicy, type SessionStore,
} from "operon-agents-core";
import { readSessionSettings, type StoredPermissionState } from "operon-agents-core/internal";
import { deepFreeze } from "./deep-freeze.ts";
import { HarnessClosedError, HarnessConfigError, SessionDependencyMissingError, SessionPolicyViolationError } from "./errors.ts";
import type { ExtensionDefinition } from "./extensions/index.ts";
import type {
  CreateSessionOptions, HarnessInfrastructure, HarnessOptions, ResumeSessionOptions, SessionBindingKey, SessionBindings,
  SessionEnvironmentBinding, SessionOpenInfo, SessionOperation, SessionOrigin,
} from "./harness-options.ts";
import type { HarnessSession } from "./harness-session.ts";
import { assertNoDefaultAgentOptions } from "./session-agents.ts";
import { assertNoSharedTokens } from "./session-mcp.ts";

const SESSION_BINDING_KEYS: readonly SessionBindingKey[] = ["environment", "mcpCredentials", "mcpRuntime", "agent", "model", "tools", "extraTools", "subagentProvider", "subagentExecutor"];

export interface SessionSource {
  readonly id: string;
  readonly workDir: string;
  readonly ownerKey?: string;
  readonly requires: readonly SessionBindingKey[];
}

export interface OpenRequest<TContext> {
  /** `config` as given, validated. On a resume it replaces the stored setup. */
  readonly config?: SessionConfig;
  readonly bindings: SessionBindings<TContext>;
  readonly origin: SessionOrigin;
  mergeBindings(resolved: SessionBindings<TContext>): SessionBindings<TContext>;
  release(): Promise<void>;
}

/** Track both providers from the API boundary through validation, assembly and close.
 * Keep the original callbacks so a shared release is registered only once. */
export async function withSessionBindings<TContext>(
  host: { signal: AbortSignal; logger(): Logger },
  opts: (CreateSessionOptions<TContext> & ResumeSessionOptions<TContext>) | undefined,
  open: (request: OpenRequest<TContext>) => Promise<HarnessSession<TContext>>,
  restoring = false,
): Promise<HarnessSession<TContext>> {
  const bindings = opts?.bindings ?? {};
  const owners: SessionBindings<TContext>[] = [];
  function retain(value: SessionBindings<TContext>) {
    if (typeof value.release === "function" && !owners.some(owner => owner.release === value.release)) owners.push(value);
  }
  const release = async () => {
    for (const owner of owners.splice(0).reverse()) {
      try { await owner.release!(); }
      catch (error) { host.logger().log("warn", "session bindings release failed", { error: String(error) }); }
    }
  };
  retain(bindings);
  try {
    if (host.signal.aborted) throw new HarnessClosedError();
    if (restoring && opts && "config" in opts) {
      throw new HarnessConfigError("sessions.resume uses replaceConfig to replace the saved setup. Omit it to keep the current setup.");
    }
    const config = restoring ? opts?.replaceConfig : opts?.config;
    if (opts) assertSessionOptions(opts, config, restoring);
    return await open({
      config: config === undefined ? undefined : validConfig(config, "session config"),
      origin: opts?.origin ?? { kind: "host" },
      bindings,
      release,
      mergeBindings(resolved) {
        if (typeof resolved !== "object" || !resolved || Array.isArray(resolved)) {
          throw new HarnessConfigError("resolveBindings must return SessionBindings or undefined");
        }
        retain(resolved);
        if ("bindings" in resolved || "config" in resolved) {
          // A partially migrated resolver may already have acquired a resource.
          if ("bindings" in resolved && resolved.bindings && typeof resolved.bindings === "object") retain(resolved.bindings);
          throw new HarnessConfigError("resolveBindings must return SessionBindings directly. Pass config when opening the session.");
        }
        return {
          ...bindings, ...resolved,
          ...(bindings.mcpRuntime && resolved.mcpRuntime
            ? { mcpRuntime: { ...bindings.mcpRuntime, ...resolved.mcpRuntime } } : {}),
        };
      },
    });
  } catch (error) {
    await release();
    throw error;
  }
}

/** An option this harness does not know is an error, and one that only shapes the default agent
 *  is an error beside a complete agent — neither is a no-op. */
function assertSessionOptions<TContext>(opts: CreateSessionOptions<TContext>, input: SessionConfig | undefined, restoring: boolean): void {
  const allowed = new Set(restoring ? ["replaceConfig", "bindings", "origin"] : ["id", "workDir", "ownerKey", "title", "config", "bindings", "origin"]);
  const unknown = Object.keys(opts).filter((key) => !allowed.has(key));
  if (unknown.length) throw new HarnessConfigError(`unknown session options: ${unknown.join(", ")}; use config and bindings`);
  // A request that contradicts itself is refused as such, whatever state the session is in.
  const config = input !== null && typeof input === "object" ? input : undefined;
  if (opts.bindings?.agent !== undefined || config?.agent !== undefined) {
    assertNoDefaultAgentOptions(
      { modelSettings: config?.modelSettings, tools: opts.bindings?.tools ?? config?.tools, appendSystemPrompt: config?.appendSystemPrompt, maxStepsPerTurn: config?.limits?.maxStepsPerTurn },
      "this session",
    );
  }
}

interface StoredSetup {
  readonly config: SessionConfig;
  readonly requires: readonly SessionBindingKey[];
}

export interface AssembleArgs<TContext> {
  readonly lease?: SessionLease;
  readonly operation: SessionOperation;
  readonly id: string;
  readonly workDir: string;
  readonly store: SessionStore;
  readonly request: OpenRequest<TContext>;
  readonly source?: SessionSource;
  readonly ownerKey?: string;
  readonly title?: string;
}

/** Session-store key holding a session's stored setup: `{ version, config, requires }`. */
const SESSION_CONFIG_STATE_KEY = "session:config";
/** Where the per-session extension params lived before `session:config`. Read for sessions stored
 *  back then (as `config.extensions`), never written. */
const EXTENSION_PARAMS_STATE_KEY = "extensions:params";

/** The core stores runtime settings separately. A live model clears the core's model key,
 * so retain its explicit config id for the next binding resolution. */
function storedSessionConfig(config: SessionConfig, boundModel: ChatModel | undefined): SessionConfig {
  const { model, thinking: _thinking, permission, ...rest } = config;
  const { mode: _mode, ...permissionConfig } = permission ?? {};
  return {
    ...rest,
    ...(boundModel !== undefined && model !== undefined ? { model } : {}),
    ...(Object.keys(permissionConfig).length > 0 ? { permission: permissionConfig } : {}),
  };
}

export function validConfig(config: unknown, where: string): SessionConfig {
  try {
    return structuredClone(parseSessionConfig(config, where));
  } catch (error) {
    throw new HarnessConfigError(error instanceof Error ? error.message : String(error));
  }
}

/** The setup stored with a session: what it was explicitly configured with, and which kinds of
 *  live object it was opened on. A session from before this record existed has only its
 *  extension params, under their old key. */
export async function readStoredSetup(id: string, store: SessionStore): Promise<StoredSetup> {
  const raw = (await store.getState(SESSION_CONFIG_STATE_KEY)) as { readonly config?: unknown; readonly requires?: unknown } | null;
  if (raw !== null && typeof raw === "object") {
    const config = validConfig(raw.config, `the stored setup of session "${id}"`);
    const requires = Array.isArray(raw.requires) ? raw.requires.filter((key): key is SessionBindingKey => SESSION_BINDING_KEYS.includes(key as SessionBindingKey)) : [];
    return { config, requires };
  }
  const params = (await store.getState(EXTENSION_PARAMS_STATE_KEY)) as Record<string, unknown> | null;
  return { config: params !== null && typeof params === "object" ? { extensions: params } : {}, requires: [] };
}

/** A fork does not inherit the parameters of an extension that says they identify one session. */
function forkedSetup(config: SessionConfig, definitions: readonly ExtensionDefinition[]): SessionConfig {
  if (config.extensions === undefined) return config;
  const dropped = new Set(definitions.filter((definition) => definition.forkParams === "drop").map((definition) => definition.id));
  if (dropped.size === 0) return config;
  const extensions = Object.fromEntries(Object.entries(config.extensions).filter(([id]) => !dropped.has(id)));
  const { extensions: _extensions, ...rest } = config;
  return Object.keys(extensions).length > 0 ? { ...rest, extensions } : rest;
}

/** Resolve one immutable view before connecting capabilities. The same object is
 * shared by the resolver, extensions and the public session. */
export async function prepareSession<C>(args: AssembleArgs<C>, host: {
  signal: AbortSignal;
  defaults: SessionConfig;
  policy: SessionPolicy;
  infrastructure: HarnessInfrastructure;
  definitions(): readonly ExtensionDefinition[];
  resolveBindings: HarnessOptions<C>["resolveBindings"];
}) {
  const { operation, id, workDir, store, request } = args;
  const [stored, saved] = await Promise.all([
    operation === "create" ? { config: {}, requires: [] } as StoredSetup : readStoredSetup(id, store),
    readSessionSettings(operation === "create" ? undefined : store),
  ]);
  const runtimeMode = saved.permission?.mode;
  const inherited = resolveSessionConfig(operation === "fork" ? forkedSetup(stored.config, host.definitions()) : stored.config, {
    ...(typeof saved.model === "string" ? { model: saved.model } : {}),
    ...(saved.thinking !== undefined ? { thinking: saved.thinking } : {}),
    ...(runtimeMode !== undefined ? { permission: { mode: runtimeMode } } : {}),
  });
  const asked = request.config ?? {};
  // Explicit configuration, by operation: a create has only what it was given; a resume keeps
  // the stored setup unless handed a `replaceConfig`, which replaces it (the three runtime values a
  // setter owns survive when the new config does not name them); a fork adjusts its source's.
  let explicit: SessionConfig;
  if (operation === "create") explicit = asked;
  else if (operation === "restore" && request.config !== undefined) {
    const kept: SessionConfig = {
      ...(inherited.model !== undefined ? { model: inherited.model } : {}),
      ...(inherited.thinking !== undefined ? { thinking: inherited.thinking } : {}),
      ...(inherited.permission?.mode !== undefined ? { permission: { mode: inherited.permission.mode } } : {}),
    };
    explicit = resolveSessionConfig(kept, asked);
  } else explicit = resolveSessionConfig(inherited, asked);

  let effective = resolveSessionConfig(host.defaults, explicit);
  const pluginServers = explicit.mcp === undefined && effective.mcp !== false ? host.infrastructure.pluginManager?.mcpServerConfigs() : undefined;
  if (pluginServers !== undefined) effective = { ...effective, mcp: { servers: { ...(effective.mcp && effective.mcp.servers), ...structuredClone(pluginServers) } } };
  deepFreeze(effective);
  const strictPolicy = host.policy.strictIsolation === true;
  if (strictPolicy && effective.mcp) {
    assertNoSharedTokens(effective.mcp.servers);
    const secrets = inlineMcpSecretPaths(effective);
    if (secrets.length) throw new SessionPolicyViolationError(id, "mcp", `inline MCP secrets (${secrets.join(", ")}) are disabled. Use bindings.mcpCredentials.`);
  }
  const violation = sessionPolicyViolation(effective, host.policy);
  if (violation !== undefined) throw new SessionPolicyViolationError(id, violation.field, violation.reason);

  const info: SessionOpenInfo = {
    operation,
    origin: request.origin,
    ...(args.source !== undefined
      ? { source: { id: args.source.id, workDir: args.source.workDir, ...(args.source.ownerKey !== undefined ? { ownerKey: args.source.ownerKey } : {}) } }
      : {}),
  };
  let bindings = request.bindings;
  const resolve = host.resolveBindings;
  if (resolve !== undefined) {
    const resolved = await resolve({
      ...info,
      session: { id, workDir, ...(args.ownerKey !== undefined ? { ownerKey: args.ownerKey } : {}), ...(args.title !== undefined ? { title: args.title } : {}) },
      config: effective,
      signal: host.signal,
    });
    if (resolved !== undefined) bindings = request.mergeBindings(resolved);
  }
  if (strictPolicy && bindings.environment === undefined && !(host.infrastructure.environment instanceof NullEnvironment)) {
    throw new SessionPolicyViolationError(id, "bindings.environment", "this host isolates every session, so each one must be opened on its own environment; without one its tools would run in the harness's own");
  }

  // What the session was created on must be provided again. A session an extension creates
  // from another must stay inside that one's execution boundary: where the source runs in an
  // environment of its own, so must this one (its agent, model and tools are its own affair).
  // Nothing here falls back to a default resource.
  const needed = operation === "create"
    ? (request.origin.kind === "extension" ? (args.source?.requires ?? []) : [])
    : stored.requires;
  const missing = needed.filter((key) => bindings[key] === undefined);
  if (missing.length > 0) throw new SessionDependencyMissingError(id, missing);

  // Defaults apply afresh on restore. Persist only the explicit settings.
  const storedConfig = storedSessionConfig(explicit, bindings.model);
  const requires = SESSION_BINDING_KEYS.filter((key) => bindings[key] !== undefined || (operation !== "create" && stored.requires.includes(key)));
  const changed = !isDeepStrictEqual({ config: storedConfig, requires }, stored);
  if (changed) {
    // Checked before anything is connected; written only once the open has succeeded, so a
    // setup that cannot be assembled never replaces one that could.
    const secrets = inlineMcpSecretPaths(storedConfig);
    if (secrets.length > 0 && (strictPolicy || host.policy.allowInlineMcpSecrets !== true)) {
      throw new HarnessConfigError(`session "${id}" would store MCP secrets as given (${secrets.join(", ")}). Read the token from the environment (bearerTokenEnvVar), hand credentials out per connect (bindings.mcpCredentials), or — on a single-user host whose session store is as trusted as its config file — set policy.allowInlineMcpSecrets.`);
    }
  }

  const pending: Record<string, unknown> = {};
  if (changed) pending[SESSION_CONFIG_STATE_KEY] = { version: 1, config: storedConfig, requires };
  const model = bindings.model ?? explicit.model;
  const modelId = typeof model === "string" ? model : undefined;
  if (modelId !== saved.model) pending[SESSION_MODEL_KEY] = modelId ?? null;
  if (explicit.thinking !== saved.thinking) pending[SESSION_THINKING_KEY] = explicit.thinking;
  const mode = explicit.permission?.mode;
  const permission: StoredPermissionState | undefined = mode === runtimeMode ? saved.permission : { mode, grants: saved.permission?.grants ?? [] };
  if (mode !== runtimeMode) pending[SESSION_PERMISSION_KEY] = permission;
  const settings: typeof saved = { model, thinking: explicit.thinking, permission, pending };

  async function commit(): Promise<void> {
    const keys = Object.keys(pending);
    if (keys.length > 0) {
      if (store.putSessionSettings) await store.putSessionSettings(pending);
      else await commitLegacySettings(store, pending, keys);
    }
    // Setters are durable immediately after the open transaction ends.
    delete settings.pending;
    const finalMode = (pending[SESSION_PERMISSION_KEY] as { mode?: typeof mode } | undefined)?.mode;
    if (finalMode !== undefined && finalMode !== runtimeMode) {
      await appendAudit(store, { type: "permission.set_mode", mode: finalMode }, DEFAULT_ADDRESS).catch(error => {
        host.infrastructure.logger?.log("warn", "failed to journal permission.set_mode", { error: String(error) });
      });
    }
  }
  return { effective, explicit, bindings, info, requires, settings, commit };
}

/** Custom stores predating atomic settings writes can still recover from a rejected write.
 * Crash atomicity requires the store's putSessionSettings implementation. */
async function commitLegacySettings(store: SessionStore, pending: Record<string, unknown>, keys: string[]): Promise<void> {
  const before = await Promise.all(keys.map(key => store.getState(key)));
  let written = 0;
  try {
    for (const key of keys) {
      await store.putState(key, pending[key]);
      written++;
    }
  } catch (error) {
    const failures: unknown[] = [error];
    for (let i = written - 1; i >= 0; i--) {
      const key = keys[i]!;
      try {
        if (before[i] == null) await store.deleteState(key);
        else await store.putState(key, before[i]);
      } catch (rollback) { failures.push(rollback); }
    }
    if (failures.length > 1) throw new AggregateError(failures, "Session settings rollback failed");
    throw error;
  }
}

export function additionalEnvironmentsOf(sessionId: string, bindings: Pick<SessionBindings, "environmentName" | "additionalEnvironments">): SessionEnvironmentInput[] | undefined {
  if (bindings.environmentName !== undefined) {
    const rootInvalid = invalidEnvironmentName(bindings.environmentName);
    if (rootInvalid !== undefined) throw new HarnessConfigError(`session "${sessionId}": bindings.environmentName: ${rootInvalid}`);
  }
  const given = bindings.additionalEnvironments;
  if (given === undefined) return undefined;
  const out: SessionEnvironmentInput[] = [];
  for (const [name, value] of Object.entries(given)) {
    const invalid = invalidEnvironmentName(name);
    if (invalid !== undefined) throw new HarnessConfigError(`session "${sessionId}": bindings.additionalEnvironments: ${invalid}`);
    out.push(environmentInputOf(name, value));
  }
  return out;
}

export function environmentInputOf(name: string, value: Environment | EnvironmentFactory | SessionEnvironmentBinding): SessionEnvironmentInput {
  if (typeof value === "function" || !("environment" in value)) return { name, environment: value as Environment | EnvironmentFactory };
  return {
    name,
    environment: value.environment,
    ...(value.description !== undefined ? { description: value.description } : {}),
    ...(value.identity !== undefined ? { identity: value.identity } : {}),
    ...(value.subagentAccess !== undefined ? { subagentAccess: value.subagentAccess } : {}),
    ...(value.metadata !== undefined ? { metadata: value.metadata } : {}),
    ...(value.release !== undefined ? { release: value.release } : {}),
  };
}
