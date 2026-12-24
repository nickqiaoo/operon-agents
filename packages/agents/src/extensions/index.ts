import { readSessionLog, type Capability, type RunContributions, type SessionContext, type RunContext } from "operon-agents-core";
import type { ExtensionDefinition, ExtensionHost, SessionStartReason } from "./types.ts";
import { ExtensionRuntime } from "./runtime.ts";

export { ExtensionRuntime } from "./runtime.ts";
export { ExtensionLoader, createExtensionLoader } from "./loader.ts";
export { ServiceRegistry, ServiceUnavailableError, deadServiceHandle } from "./services.ts";
export { HarnessExtensionManager, ExtensionSettingsInvalidError, stageDefinition } from "./manager.ts";
export type { ExtensionHostBridge, ExtensionStatus, StagingOptions, HeldSession, StagedDefinition } from "./manager.ts";
export { createFileSettingsStore, resolveSettings, validateSettings, validateSettingsSchema, SETTINGS_PERMISSION_MODES } from "./settings.ts";
export type { ExtensionSettingsStore, ExtensionSettingsView, SettingsFormat, SettingsIssue, SettingsSchema, SettingsSchemaType } from "./settings.ts";
export type { ServiceOptions, ServiceUnavailableReason } from "./services.ts";
export type { ExtensionManifest, ExtensionFileState, ExtensionFileStatus, ExtensionAttachTarget } from "./loader.ts";
export type {
  ExtensionActions,
  ExtensionAPI,
  ExtensionCommand,
  ExtensionCommandResult,
  ExtensionRecordEntry,
  ExtensionSteerOptions,
  ExtensionDefinition,
  ExtensionHostContext,
  ExtensionInheritedSetting,
  ExtensionEventContext,
  ExtensionEventMap,
  ExtensionEventName,
  ExtensionHandler,
  ExtensionHost,
  ExtensionModelRequestEvent,
  ExtensionModelRequestResult,
  ExtensionModelResponseEvent,
  ExtensionResultMap,
  ExtensionRunSettledEvent,
  ExtensionRunSettledResult,
  ExtensionRunStartEvent,
  ExtensionRunStartResult,
  ExtensionSessionContext,
  ExtensionSessionEventContext,
  ExtensionSessionEndEvent,
  ExtensionSessionStartEvent,
  ExtensionState,
  ExtensionToolSpec,
  ExtensionStepEndEvent,
  ExtensionStepEndResult,
  ExtensionStepStartEvent,
  ExtensionStepStartResult,
  ExtensionToolAuthorizeEvent,
  ExtensionToolAuthorizeResult,
  ExtensionToolCallEvent,
  ExtensionToolCallResult,
  ExtensionToolResultEvent,
  ExtensionCompactionBeforeEvent,
  ExtensionCompactionBeforeResult,
  ExtensionProviderHeadersEvent,
  ExtensionProviderHeadersResult,
  ExtensionProviderPayloadEvent,
  ExtensionProviderPayloadResult,
  ExtensionProviderResponseEvent,
  ProviderHeaders,
  ExtensionSessionState,
  HarnessSessionHandle,
  ExtensionSessionOptions,
  ModelProvider,
  SessionEndReason,
  SessionStartReason,
} from "./types.ts";

/** Map extension registrations onto the existing ordered loop hooks. */
function contributions(runtime: ExtensionRuntime): RunContributions {
  return {
    toolProviders: [{ id: runtime.id, listTools: () => runtime.listTools() }],
    toolFilters: [runtime.filterTools],
    gates: { compaction: runtime.compactionGate },
    // Stable array references — `session` fills them before any run assembles.
    injectors: runtime.listInjectors(),
    // Read at each run's assembly: absent while no provider-tier handler is registered, so such a
    // request is left byte-identical.
    get provider() { return runtime.providerHooks; },
    hooks: runtime.hooks,
  };
}

interface ExtensionOptions {
  readonly startReason?: SessionStartReason;
  readonly host?: ExtensionHost;
  readonly params?: Readonly<Record<string, unknown>>;
}

/** One fixed framework component. Only the extension runtimes inside it can change. */
export class ExtensionCapability implements Capability {
  readonly name = "extensions";
  readonly services = new Map<string, unknown>();
  private readonly mounted = new Map<string, ExtensionRuntime>();
  private readonly definitions: readonly ExtensionDefinition[];
  private readonly options: ExtensionOptions;
  private ctx?: SessionContext;

  constructor(definitions: readonly ExtensionDefinition[], options: ExtensionOptions = {}) {
    const seen = new Set<string>();
    for (const { id } of definitions) {
      if (seen.has(id)) throw new Error("duplicate extension id: " + id);
      seen.add(id);
    }
    this.definitions = [...definitions];
    this.options = options;
  }

  get runtimes(): readonly ExtensionRuntime[] { return [...this.mounted.values()]; }
  get commands() { return this.runtimes.flatMap((runtime) => runtime.commands); }
  get contributions(): readonly RunContributions[] { return this.runtimes.map(contributions); }

  async openSession(ctx: SessionContext): Promise<void> {
    if (!ctx.controls || !ctx.getCapabilityData) throw new Error("Extensions require session controls and scoped data.");
    this.ctx = ctx;
    for (const definition of this.definitions) {
      if (this.options.params?.[definition.id] === false) continue;
      try {
        await this.mount(definition, false);
      } catch (error) {
        // A failed setup rolls back that runtime's registrations. Other extensions still open.
        ctx.logger?.log("warn", "extension setup failed", { extension: definition.id, error: String(error) });
      }
    }
  }

  async attach(definition: ExtensionDefinition): Promise<void> {
    await this.mount(definition, true);
  }

  private async mount(definition: ExtensionDefinition, attaching: boolean): Promise<void> {
    const { id } = definition;
    const ctx = this.ctx;
    if (!ctx?.controls || !ctx.getCapabilityData) throw new Error("Extension host is closed.");
    if (this.mounted.has(id)) throw new Error("Extension already attached: " + id);
    const params = this.options.params?.[id];
    if (params === false) throw new Error("Extension opted out for this session: " + id);
    const runtime = new ExtensionRuntime(definition, {
      host: this.options.host, params, startReason: attaching ? "attach" : this.options.startReason,
    });
    await runtime.open({
      environment: ctx.environment, events: ctx.events, steer: ctx.steer, controls: ctx.controls,
      readLog: () => readSessionLog(ctx), store: ctx.store,
    }, { ...ctx, ...ctx.getCapabilityData(id) });
    if (this.ctx !== ctx) {
      await runtime.close();
      throw new Error("Extension host closed during setup.");
    }
    this.mounted.set(id, runtime);
    const handle = runtime.exposedHandle();
    if (handle !== undefined) this.services.set(id, handle);
  }

  async detach(id: string): Promise<void> {
    const runtime = this.mounted.get(id);
    if (!runtime) throw new Error(`unknown extension "${id}"`);
    this.mounted.delete(id);
    this.services.delete(id);
    await runtime.close("detach");
  }

  start(ctx: RunContext): void {
    for (const runtime of this.mounted.values()) runtime.attachRun(ctx);
  }

  stop(): void {
    for (const runtime of [...this.mounted.values()].reverse()) runtime.detachRun();
  }

  async closeSession(): Promise<void> {
    this.ctx = undefined;
    const runtimes = [...this.mounted.values()].reverse();
    this.mounted.clear();
    this.services.clear();
    for (const runtime of runtimes) await runtime.close();
  }
}

/** Retain the spreadable factory used by low-level Runner hosts. */
export function extensionsCapability(definitions: readonly ExtensionDefinition[], options: ExtensionOptions = {}): [ExtensionCapability] {
  return [new ExtensionCapability(definitions, options)];
}
