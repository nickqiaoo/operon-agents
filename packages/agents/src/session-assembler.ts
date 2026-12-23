import {
  createAutoApprover, EnvironmentTableError, ListenerSink, LocalEnvironment, NullEnvironment, readSessionTails, Session,
  SessionProjection, allowedMcpTransports,
  type AutoApprover, type Capability, type Logger, type McpTransportKind, type Runner, type SessionConfig, type SessionPolicy,
} from "operon-agents-core";
import { recoverOrphanedTurns, readSessionInterruption } from "operon-agents-core/internal";
import { HarnessConfigError, SessionPolicyViolationError } from "./errors.ts";
import type { ExtensionDefinition } from "./extensions/index.ts";
import type { HarnessInfrastructure, HarnessOptions, SessionCapabilityContext, SessionOperation } from "./harness-options.ts";
import { HarnessSession, MutableResponder } from "./harness-session.ts";
import type { SessionAgents } from "./session-agents.ts";
import type { SessionRegistry } from "./session-manager.ts";
import { additionalEnvironmentsOf, prepareSession, type AssembleArgs } from "./session-setup.ts";

/** The harness as one open sees it. */
export interface AssemblyHost<C> {
  readonly options: HarnessOptions<C>;
  readonly defaults: SessionConfig;
  readonly policy: SessionPolicy;
  readonly infrastructure: HarnessInfrastructure;
  readonly signal: AbortSignal;
  readonly logger: Logger;
  readonly agents: SessionAgents<C>;
  readonly runner: Runner<C>;
  readonly registry: Pick<SessionRegistry<C>, "publish" | "retire">;
  definitions(): readonly ExtensionDefinition[];
  capabilities(ctx: SessionCapabilityContext, operation: SessionOperation): Promise<readonly Capability[]>;
  /** A session now exists, gated: called before anything can start a run on it. */
  onBuilt(session: HarnessSession<C>): void;
}

type Setup<C> = Awaited<ReturnType<typeof prepareSession<C>>>;

/** Things to undo, newest first. Every step runs even if an earlier one fails, and a failure is
 *  logged: it never masks the error that caused the undoing. */
class Undo {
  private readonly steps: { readonly what: string; readonly run: () => void | Promise<void> }[] = [];
  private readonly logger: Logger;
  private readonly sessionId: string;

  constructor(logger: Logger, sessionId: string) {
    this.logger = logger;
    this.sessionId = sessionId;
  }

  add(what: string, run: () => void | Promise<void>): void {
    this.steps.push({ what, run });
  }

  /** Forget what is recorded: something else owns it now. */
  handOver(): void {
    this.steps.length = 0;
  }

  async run(): Promise<void> {
    for (const { what, run } of this.steps.splice(0).reverse()) {
      try {
        await run();
      } catch (error) {
        this.logger.log("warn", `session cleanup: ${what} failed`, { sessionId: this.sessionId, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
}

/**
 * Create, restore and fork share one transaction: settle the setup, connect, bind the agent,
 * publish. The session is released to run only once every step has succeeded; a failure at any
 * point undoes what was built and leaves the stored setup as it was. (The durable record is the
 * registry's: it made it, and removes it.)
 */
export async function assembleSession<C>(args: AssembleArgs<C>, host: AssemblyHost<C>): Promise<HarnessSession<C>> {
  const { operation, id, store, request } = args;
  // One read view for the whole open, where the store can give one.
  const endSnapshot = store.beginStateSnapshot?.();
  // Lives as long as the session: its bindings, and what `onOpened` listeners asked to dispose.
  const held = new Undo(host.logger, id);
  held.add("release bindings", request.release);
  // Built by this open, and the session's own to close once there is one.
  const built = new Undo(host.logger, id);
  try {
    const setup = await prepareSession(args, { ...host, resolveBindings: host.options.resolveBindings });
    const selection = host.agents.select(id, setup.effective, setup.bindings);
    const connected = await connect(args, host, setup, built);
    const { core } = connected;

    if (selection.given === undefined && host.defaults.model === undefined && setup.explicit.model === undefined
      && setup.bindings.model === undefined && core.modelSetting === undefined) {
      throw new HarnessConfigError(`session "${id}" has no model: name one in the harness configuration (\`config.defaults.model\`, or \`model\`), in the session's own, or run a complete agent`);
    }
    // A factory can return a fileless environment, so the tools are chosen only now.
    const { agent, runOverrides } = await host.agents.build(selection, setup.effective, setup.bindings, core.environment instanceof NullEnvironment);
    core.seedExecution(agent.name, connected.log, connected.interruption);
    if (setup.effective.thinking !== undefined) core.setDefaultThinking(setup.effective.thinking);

    const allowedModes = host.policy.permission?.allowedModes;
    const session: HarnessSession<C> = new HarnessSession<C>({
      core, agent, runner: host.runner, runOverrides,
      events: connected.events, responder: connected.responder, projection: connected.projection,
      workDir: args.workDir,
      ownerKey: args.ownerKey,
      config: setup.effective,
      requires: setup.requires,
      hasCallerBindings: Object.keys(request.bindings).length > 0,
      allowedModes,
      // Present, even as undefined, a session's own context replaces the harness's.
      context: Object.hasOwn(setup.bindings, "context") ? setup.bindings.context : host.options.context,
      onClosed: () => host.registry.retire(session, () => held.run()),
    });
    built.handOver();
    built.add("close session", () => session.close());
    host.onBuilt(session);

    // The mode a session remembered from a runtime switch is held to today's policy as well.
    const mode = core.permissionModeSetting;
    if (allowedModes !== undefined && mode !== undefined && !allowedModes.includes(mode)) {
      throw new SessionPolicyViolationError(id, "permission.mode", `permission mode "${mode}", which this session was last switched to, is not allowed here (allowed: ${allowedModes.join(", ") || "none"}); restore it with a \`replaceConfig.permission.mode\` that is`);
    }
    // Running subagents from a dead process (or copied by a fork) have no live task to reconnect to.
    if (operation !== "create") await session.background?.reconcileSubagents();
    await host.registry.publish(session, setup.info, (dispose) => held.add("dispose listener", dispose), setup.commit);
    return session;
  } catch (error) {
    await built.run();
    // After the session: a listener can close the gated handle and still return a disposer.
    await held.run();
    throw error;
  } finally {
    endSnapshot?.();
  }
}

/** Open the core session: its history read once, its projection attached, its capabilities up. */
async function connect<C>(args: AssembleArgs<C>, host: AssemblyHost<C>, setup: Setup<C>, built: Undo) {
  const { operation, id, workDir, store } = args;
  const { effective, bindings, settings } = setup;
  const { infrastructure, policy } = host;
  const strict = policy.strictIsolation === true;
  const events = new ListenerSink();
  const responder = new MutableResponder();
  // This open's environment, else the harness's default, else the local machine at the session's
  // own workDir. The session only OPERATES one it was given.
  const environment = bindings.environment ?? (infrastructure.environment instanceof NullEnvironment
    ? new NullEnvironment() : infrastructure.environment ?? new LocalEnvironment(workDir));
  const additionalEnvironments = additionalEnvironmentsOf(id, bindings);

  // ONE open-time log read, shared: every shard from its newest checkpoint on (each checkpoint
  // carries the history and lifecycle before it). The projection seeds from it, and Session.open
  // receives it as `preloadedLog`, so its capability restore and context pre-build fold the same
  // `Message` objects. The projection attaches BEFORE Session.open: no events flow yet, so the
  // seed cannot race the subscription, and what capabilities emit during open is folded too.
  const [tails, interruption] = await Promise.all([
    readSessionTails(store),
    operation === "create" ? null : readSessionInterruption(store),
  ]);
  const projection = await SessionProjection.attach({ id, store, events }, tails);
  built.add("detach projection", () => projection.detach());
  const recovered = await recoverOrphanedTurns(id, store, projection, interruption !== null);
  for (const record of recovered) projection.applyRecord(record);
  const log = recovered.length > 0 ? [...tails, ...recovered] : tails;

  const capabilities = await host.capabilities({
    sessionId: id, workDir, ownerKey: args.ownerKey,
    config: effective, bindings, shared: infrastructure, policy,
    localTasks: bindings.subagentExecutor === undefined ? host.options.localTasks : undefined,
  }, operation);
  // The process's instruction cache describes the harness's own disk, and only that.
  const readLocal = bindings.environment === undefined && infrastructure.environment === undefined ? infrastructure.readLocalInstruction : undefined;
  const core = await Session.open({
    sessionId: id, store, events, responder, capabilities, environment,
    ...(additionalEnvironments !== undefined && additionalEnvironments.length > 0 ? { additionalEnvironments } : {}),
    environmentName: bindings.environmentName,
    subagentEnvironmentAccess: bindings.subagentEnvironmentAccess,
    readProjectInstructions: !strict && (readLocal === undefined || ((frame, path, read) => frame === environment ? readLocal(path, read) : read())),
    instructionUpdates: setup.effective.instructionUpdates,
    preloadedLog: log,
    preloadedSettings: settings,
    // A fresh session has an empty log; anything else is a reopen. Telemetry is the only reader.
    resumed: tails.length > 0,
    permissionOptions: {
      mode: effective.permission?.mode ?? "workspace",
      rules: effective.permission?.rules,
      hostRules: policy.permission?.rules,
      autoApprover: sessionApprover(host.options.autoApprover, effective),
    },
    logger: infrastructure.logger,
    tracing: infrastructure.tracing,
    telemetry: host.options.telemetry,
    // A leased host needs the durable sequence before it can publish output.
    eventPublication: args.lease !== undefined ? "committed" : host.options.config?.eventPublication,
  }).catch((error: unknown) => {
    // A table the bindings describe wrongly (a bad name, one the session never declared) is
    // the host's configuration, like every other refusal here.
    if (error instanceof EnvironmentTableError) throw new HarnessConfigError(`session "${id}": ${error.message}`);
    throw error;
  });
  built.add("close core", () => core.close());

  // A custom capability factory may not honour policy; what it connected is still visible.
  const transports: readonly McpTransportKind[] | undefined = allowedMcpTransports(policy);
  const refused = transports === undefined ? [] : (core.mcp?.list() ?? []).filter((view) => !transports.includes(view.transport));
  if (refused.length > 0) {
    throw new SessionPolicyViolationError(id, "mcp", `MCP server ${refused.map((view) => `"${view.name}"`).join(", ")} runs over ${refused[0]!.transport}, which this host does not allow`);
  }
  return { core, events, responder, projection, log, interruption };
}

/** The judge `auto` mode consults, with this session's own rules. The mode can change at runtime
 *  or come back from the journal, so the default judge is made only when a call first needs one. */
function sessionApprover(given: AutoApprover | undefined, config: SessionConfig): AutoApprover {
  let judge = given;
  const autoApproval = config.permission?.autoApproval;
  return {
    classify(input) {
      judge ??= createAutoApprover();
      return judge.classify(autoApproval !== undefined ? { ...input, autoApproval } : input);
    },
  };
}
