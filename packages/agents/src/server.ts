import { NullEnvironment, type HarnessConfig } from "operon-agents-core";
import type { SessionManager } from "./session-manager.ts";
import {
  Harness, HarnessConfigError, type CreateSessionOptions, type HarnessSession,
  type HarnessInfrastructure, type HarnessOptions, type ResolveBindingsRequest,
} from "./harness.ts";

type Shared = Pick<HarnessInfrastructure, "logger" | "sessionRepository" | "tracing" | "close">;
type OwnedRequest = ResolveBindingsRequest & { readonly session: { readonly ownerKey: string } };

/** One worker, many owners. The host supplies authentication and any live credentials. */
export interface ServerDeploymentOptions<C = unknown> extends Omit<HarnessOptions<C>,
  "config" | "context" | "infrastructure" | "extensionDir" | "extensionDataDir" | "extensionSettings" | "resolveBindings"> {
  readonly config?: Partial<HarnessConfig>;
  readonly infrastructure?: () => Shared | Promise<Shared>;
  readonly resolveBindings?: (request: OwnedRequest) => ReturnType<NonNullable<HarnessOptions<C>["resolveBindings"]>>;
}

type OwnedCreate<C> = CreateSessionOptions<C> & { readonly ownerKey: string };
interface ServerSessions<C> extends SessionManager<C> {
  create(options: OwnedCreate<C>): Promise<HarnessSession<C>>;
}

/** Prefer sessions.for(verifiedOwner). The trusted root can create only with an explicit owner. */
export interface ServerHarness<C = unknown> extends Harness<C> {
  readonly sessions: ServerSessions<C>;
}

export async function createServerHarness<C = unknown>(
  options: ServerDeploymentOptions<C> = {},
): Promise<ServerHarness<C>> {
  const { config, infrastructure, resolveBindings, ...engine } = options;
  for (const key of ["extensionDir", "extensionDataDir", "extensionSettings", "context"]) {
    if (key in engine) throw new HarnessConfigError(`Server preset does not accept a global ${key}`);
  }
  if (engine.localTasks && (!Number.isSafeInteger(engine.localTasks.maxRunningTasks) || engine.localTasks.maxRunningTasks <= 0)) {
    throw new HarnessConfigError("localTasks.maxRunningTasks must be a positive integer");
  }
  const parts = await infrastructure?.() ?? {};
  for (const key of ["environment", "mcpServers", "mcpServerConfigs", "oauthService", "skillRegistry", "pluginManager"]) {
    if (key in parts) {
      await parts.close?.();
      throw new HarnessConfigError(`Server preset does not accept shared ${key}. Supply session bindings instead.`);
    }
  }
  try {
    return new Harness<C>({
      ...engine,
      config: {
        ...config,
        workDir: config?.workDir ?? "/",
        defaults: config?.defaults ?? {},
        policy: { ...config?.policy, requireOwnerKey: true, strictIsolation: true, allowInlineMcpSecrets: false },
        eventPublication: "committed",
      },
      infrastructure: () => ({ ...parts, environment: new NullEnvironment() }),
      // The harness verifies the owner before invoking any resolver.
      resolveBindings: resolveBindings as HarnessOptions<C>["resolveBindings"],
    });
  } catch (error) {
    await parts.close?.();
    throw error;
  }
}
