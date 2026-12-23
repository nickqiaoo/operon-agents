import type {
  SessionConfig,
  SessionBindings,
  Environment,
  EnvironmentFactory,
} from "operon-agents";
import type { AgentRef, EnvironmentRef } from "../protocol/types.ts";
import { ManagedInvalidRequestError } from "./errors.ts";

/**
 * Which session a registry is resolving for. Handed to both registries by the worker on every
 * open — creating a managed session resolves nothing — so a host can choose per session — per
 * tenant — the agent, the environment and the credentials (`bindings.mcpCredentials`) it
 * runs with.
 */
export interface ManagedSessionContext {
  /** Worker-stamped lineage. Hosts may use it to reconnect the root's sandbox. */
  readonly subagent?: {
    readonly rootSessionId: string;
    readonly parentSessionId: string;
    readonly taskId: string;
    readonly agentId: string;
    readonly type: string;
    readonly depth: number;
    readonly background: boolean;
  };
  readonly sessionId: string;
  /** Stamped by `SessionService({ ownerKey })` at create. Trusted: no client can set it. */
  readonly ownerKey?: string;
  /**
   * The create request's `metadata`. Untrusted: a client wrote it. A host that acts on it (a
   * vault id, a repository) must check it against `ownerKey`, or a client names another
   * tenant's.
   */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface AgentResolution<TContext = unknown> {
  readonly config?: SessionConfig;
  readonly bindings?: SessionBindings<TContext>;
}

export interface ManagedAgentRegistry<TContext = unknown> {
  resolve(ref: AgentRef, session: ManagedSessionContext): AgentResolution<TContext> | Promise<AgentResolution<TContext>>;
}

/** Let managed sessions use the Harness's configured default Agent. */
export class DefaultAgentRegistry<TContext = unknown> implements ManagedAgentRegistry<TContext> {
  private readonly id: string;

  constructor(id = "default") {
    this.id = id;
  }

  resolve(ref: AgentRef): AgentResolution<TContext> {
    if (ref.id !== this.id) throw new ManagedInvalidRequestError(`unknown agent "${ref.id}"`);
    return {};
  }
}

export interface EnvironmentResolution {
  /** Durable working directory recorded by the SessionRepository. */
  readonly workDir: string;
  /** Optional per-session execution backend. Lifecycle remains provider-owned. */
  readonly environment?: Environment | EnvironmentFactory;
}

export interface ManagedEnvironmentRegistry {
  resolve(ref: EnvironmentRef, session: ManagedSessionContext): EnvironmentResolution | Promise<EnvironmentResolution>;
}

export class StaticEnvironmentRegistry implements ManagedEnvironmentRegistry {
  private readonly environments: Readonly<Record<string, EnvironmentResolution>>;

  constructor(environments: Readonly<Record<string, EnvironmentResolution>>) {
    this.environments = environments;
  }

  resolve(ref: EnvironmentRef): EnvironmentResolution {
    const resolution = this.environments[ref.id];
    if (resolution === undefined) throw new ManagedInvalidRequestError(`unknown environment "${ref.id}"`);
    return resolution;
  }
}
