import { HarnessConfigError, type Harness, type HarnessSession } from "operon-agents";
import { leaseHost, type LeaseHost } from "operon-agents/internal";
import type { ManagedSessionMetadata } from "./metadata.ts";
import type { ManagedAgentRegistry, ManagedEnvironmentRegistry, ManagedSessionContext } from "./registries.ts";
import { createTaskExecutor, type ManagedTask, type ManagedTaskLimits } from "./tasks.ts";
import type { SessionWork, WorkLease } from "./work.ts";

export interface SessionOpenerOptions<TContext> {
  readonly harness: Harness<TContext>;
  readonly environments: ManagedEnvironmentRegistry;
  readonly agents: ManagedAgentRegistry<TContext>;
  readonly work: SessionWork;
  readonly taskLimits: ManagedTaskLimits;
  readonly multiTenant: boolean;
}

/**
 * Opens the runtime session behind a managed one, under a lease: resolves its environment and
 * agent, and on a multi-tenant worker refuses whatever would cross tenants.
 */
export class SessionOpener<TContext> {
  private readonly options: SessionOpenerOptions<TContext>;
  private readonly leases: LeaseHost<TContext>;
  /** Sessions this worker is opening right now, under the lease it holds for each. */
  private readonly opening = new Set<string>();
  /** The harness check, run once and remembered — a misconfigured harness fails every open alike. */
  private harnessChecked: Promise<void> | undefined;

  constructor(options: SessionOpenerOptions<TContext>) {
    this.options = options;
    this.leases = leaseHost(options.harness);
    if (!options.multiTenant) {
      console.warn("SessionWorker: single-tenant profile — sessions may share process-wide MCP connections and credentials, run MCP over stdio, and run in the worker's own environment.");
      return;
    }
    this.checkPolicy();
    // A session on this harness that the worker did not open holds no lease: its writes carry no
    // fence, and nothing resolved its tenant's environment. An extension asking the harness for
    // one (creating a session, waking a closed one) is refused here rather than run that way.
    options.harness.sessions.onOpened((session) => {
      if (!this.opening.has(session.id)) {
        throw new Error(`server profile: session ${session.id} was opened on a managed worker without a lease. Sessions here are opened by the worker when it claims them; send the session an event instead, or run the worker with profile: "single-tenant".`);
      }
    });
  }

  /** Whether another process can safely resume the sessions opened here. */
  distributed(): Promise<boolean> { return this.leases.distributed(); }

  async open(metadata: ManagedSessionMetadata, lease: WorkLease, task?: ManagedTask): Promise<{ session: HarnessSession<TContext>; restored: boolean }> {
    const { environments, agents, work, taskLimits, multiTenant } = this.options;
    const { sessionId } = lease;
    const { userId } = metadata;
    const context: ManagedSessionContext = {
      sessionId,
      ...(task ? { subagent: {
        rootSessionId: task.rootId, parentSessionId: task.parentId, depth: task.route.length,
        taskId: task.taskId, agentId: task.agentId, type: task.type, background: task.background,
      } } : {}),
      ...(userId !== undefined ? { userId } : {}),
      ...(metadata.metadata !== undefined ? { metadata: metadata.metadata } : {}),
    };
    // Agent bindings can own resources. Finish every fallible environment/profile check
    // before acquiring them, then hand ownership straight to the harness.
    const { environment, workDir } = await environments.resolve(metadata.environment, context);
    if (multiTenant) {
      await (this.harnessChecked ??= this.checkHarness());
      if (environment === undefined && !this.leases.fileless) {
        throw new HarnessConfigError(`server profile: environment "${metadata.environment.id}" resolved no environment for session ${sessionId}, so its tools would run in the harness's own. Return one per session from the environment registry, or run the worker with profile: "single-tenant".`);
      }
    }
    const agent = await agents.resolve(metadata.agent, context);
    // The managed record is the session's identity; the runtime session is made on first claim.
    // Options are passed on every open, so a loaded or loading instance is an error rather than
    // something to attach to: one lease, one instance.
    this.opening.add(sessionId);
    try {
      return await this.leases.open(lease, {
        config: agent.config ?? {},
        bindings: {
          ...agent.bindings,
          ...(multiTenant ? {
            mcpRuntime: { keepSessionAliveForTasks: false, ...agent.bindings?.mcpRuntime,
              ...(task || !work.refreshes ? { foregroundOnly: true } : {}) },
          } : {}),
          subagentExecutor: createTaskExecutor(work, lease, userId ?? "", task, taskLimits),
          ...(environment !== undefined ? { environment } : {}),
        },
        userId, workDir, title: metadata.title,
        // A committed projection proves a runtime existed. Never silently reset its context.
        createIfMissing: lease.cursor === undefined,
      });
    } finally {
      this.opening.delete(sessionId);
    }
  }

  private checkPolicy(): void {
    const { harness } = this.options;
    if (harness.policy.strictIsolation !== true) throw new Error("server profile: harness.policy.strictIsolation must be true");
    if (harness.config.eventPublication !== "committed") throw new Error("server profile: harness.config.eventPublication must be committed");
  }

  /** Multi-tenant only: the harness must not carry what every session on the process would share. */
  private async checkHarness(): Promise<void> {
    this.checkPolicy();
    const shared = (await this.leases.sharedParts()).filter((part) => part !== "skillRegistry");
    if (shared.length > 0) {
      throw new HarnessConfigError(`server profile: the harness shares ${shared.join(" and ")} across every session in the process, which on a multi-tenant worker is across tenants. Build them per session (the agent registry's config.mcp.servers / bindings.mcpCredentials), or run the worker with profile: "single-tenant".`);
    }
  }
}
