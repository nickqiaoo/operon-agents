/**
 * The file-extension manager (design: docs/architecture.md §5.4-5.5). An extension
 * is a FILE whose default export is an `ExtensionDefinition`; the manager runs its `harness` half
 * once if it has one, registers the result as a service under the extension's `id`, and hands
 * the SAME definition to every session (its `session` is the per-session half). One extension,
 * one approval, one reload — the manager turns a reload into the coordinated act: barrier →
 * swap the session half → replace the service → release.
 *
 * Trust: the code runs at HOST trust and holds `createSession`. The control point is the same
 * single one as for ordinary extensions — manual load/reload IS the approval (mtime-scoped).
 * Nothing here auto-loads or watches.
 *
 * `stageDefinition` — running `harness` against a staging host and collecting the one service, so a
 * throwing `harness` publishes nothing — is shared with the harness's by-value channel
 * (`createHarness({ extensions })` runs a `harness`-bearing definition through it with no loader).
 */
import { deepFreeze } from "../deep-freeze.ts";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ExtensionDefinition, ExtensionHostContext } from "./types.ts";
import { ExtensionLoader, type ExtensionFileStatus, type ExtensionManifest } from "./loader.ts";
import { ServiceRegistry, type ServiceOptions } from "./services.ts";
import { resolveSettings, validateSettings, type ExtensionSettingsStore, type ExtensionSettingsView, type SettingsIssue } from "./settings.ts";

/** What `harness.extensions.list()` reports for one extension folder: its file status, and its
 *  settings when its manifest declares some. */
export interface ExtensionStatus extends ExtensionFileStatus {
  readonly settings?: ExtensionSettingsView;
}

/** `setSettings` was handed a value its schema refuses; nothing was stored. */
export class ExtensionSettingsInvalidError extends Error {
  override readonly name = "ExtensionSettingsInvalidError";
  readonly extensionId: string;
  readonly issues: readonly SettingsIssue[];
  constructor(extensionId: string, issues: readonly SettingsIssue[]) {
    super(`settings for extension "${extensionId}" are invalid: ${issues.map((issue) => `${issue.path !== "" ? `${issue.path}: ` : ""}${issue.message}`).join("; ")}`);
    this.extensionId = extensionId;
    this.issues = issues;
  }
}

/** The session surface the barrier hands to a swap function. */
export interface HeldSession {
  readonly id: string;
  attachExtension(definition: ExtensionDefinition): Promise<void>;
  detachExtension(extensionId: string): Promise<void>;
  attachedExtensionIds(): readonly string[];
  attachedExtensions(): readonly { readonly id: string; readonly uses: readonly string[] }[];
}

/** The narrow harness face the manager operates through (no import cycle with harness.ts). */
export interface ExtensionHostBridge {
  readonly services: ServiceRegistry;
  /** `extensionId` is who asks: the host's `resolveBindings` is told an extension did. */
  resumeSession(id: string, extensionId: string): ReturnType<ExtensionHostContext["resumeSession"]>;
  sessionState: ExtensionHostContext["sessionState"];
  createSession(options: Parameters<ExtensionHostContext["createSession"]>[0], extensionId: string): Promise<{ readonly id: string }>;
  onSessionDeleted?: ExtensionHostContext["onSessionDeleted"];
  readSessionMessages: ExtensionHostContext["readSessionMessages"];
  sessions(): readonly HeldSession[];
  /** Rendezvous every session holding one of `extensionIds` at its run boundary, run `fn` in
   *  the quiet moment (held() reads live — sessions born gated during the barrier appear). */
  withBarrier(extensionIds: readonly string[], timeoutMs: number, fn: (held: () => readonly HeldSession[]) => Promise<void>): Promise<void>;
  warn(message: string): void;
}

interface LoadedRecord {
  /** Whether this extension's `harness` half published a service under its id. */
  readonly hasService: boolean;
  /** The definition as imported — what a settings change re-stages, without importing again
   *  (or approving a file that changed since). */
  readonly definition: ExtensionDefinition;
}

/** What staging one `harness`-bearing definition produced, before anything is published. */
export interface StagedDefinition {
  /** The one service `harness` returned, to register under the extension's id; absent when the
   *  definition has no `harness`. */
  readonly service?: { readonly name: string; readonly instance: unknown; readonly options: ServiceOptions };
  /** The definition itself — its `session` is the per-session half, mounted into every session. */
  readonly sessionDef: ExtensionDefinition;
}

export interface StagingOptions {
  /** What the registered service's `replaceable` defaults to. File extensions default to true
   *  (reload is their point); by-value ones to false (a change is a restart). */
  readonly defaultReplaceable: boolean;
  readonly dir?: string;
  /** The extension's data folder, already created. */
  readonly dataDir?: string;
  createSession: ExtensionHostContext["createSession"];
  resumeSession: ExtensionHostContext["resumeSession"];
  sessionState: ExtensionHostContext["sessionState"];
  onSessionDeleted?: ExtensionHostContext["onSessionDeleted"];
  readSessionMessages: ExtensionHostContext["readSessionMessages"];
  /** Resolve one of the definition's `uses` names to its service handle. */
  service(name: string): unknown;
  /** The extension's resolved settings — `host.settings` and `ctx.settings`. Absent when it
   *  declares none (and always by value). */
  readonly settings?: Readonly<Record<string, unknown>>;
  warn(message: string): void;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";
}

/**
 * Run a `harness`-bearing definition's `harness` half against a staging host and collect the one
 * service it returns — nothing is registered here, so a throwing `harness` publishes nothing.
 * Shared by the file manager and the harness's by-value channel. Stays synchronous when `harness`
 * is, which the by-value channel relies on to have a synchronous extension's service visible the
 * moment `createHarness` returns.
 */
export function stageDefinition(
  definition: ExtensionDefinition,
  options: StagingOptions,
): StagedDefinition | Promise<StagedDefinition> {
  const settings = options.settings;
  const sessionDef = settings === undefined ? definition : withSessionSettings(definition, settings);
  if (definition.harness === undefined) return { sessionDef };
  const host: ExtensionHostContext = {
    createSession: (sessionOptions) => options.createSession(sessionOptions),
    onSessionDeleted: options.onSessionDeleted,
    sessionState: options.sessionState,
    resumeSession: (id) => options.resumeSession(id),
    readSessionMessages: (id, pageOptions) => options.readSessionMessages(id, pageOptions),
    services: Object.freeze(Object.fromEntries((definition.uses ?? []).map((name) => [name, options.service(name)]))),
    ...(options.dir !== undefined ? { dir: options.dir } : {}),
    ...(options.dataDir !== undefined ? { dataDir: options.dataDir } : {}),
    ...(settings !== undefined ? { settings } : {}),
    warn: (message) => options.warn(`[extension ${definition.id}] ${message}`),
  };
  const finish = (instance: unknown): StagedDefinition => ({
    service: { name: definition.id, instance, options: { replaceable: options.defaultReplaceable } },
    sessionDef,
  });
  const result = definition.harness(host);
  return isPromiseLike(result) ? Promise.resolve(result).then(finish) : finish(result);
}

/** The definition, its `session` handed `settings` in its context. Everything else is read through
 *  to the original (a prototype link, so a definition that is a class instance keeps its methods). */
function withSessionSettings(definition: ExtensionDefinition, settings: Readonly<Record<string, unknown>>): ExtensionDefinition {
  const wrapped = Object.create(definition) as ExtensionDefinition;
  Object.defineProperty(wrapped, "session", {
    enumerable: true,
    value: (api: Parameters<ExtensionDefinition["session"]>[0], ctx: Parameters<ExtensionDefinition["session"]>[1]) =>
      definition.session.call(definition, api, { ...ctx, settings }),
  });
  return wrapped;
}

const DEFAULT_BARRIER_TIMEOUT_MS = 30_000;

export class HarnessExtensionManager {
  private readonly loader: ExtensionLoader;
  private readonly bridge: ExtensionHostBridge;
  /** Root of the extensions' data folders (`<root>/<id>`) — outside every code folder. */
  private readonly dataRoot: string;
  /** Every loaded extension by id, and whether its `harness` published a service. */
  private readonly loaded = new Map<string, LoadedRecord>();
  /** Definitions newborn sessions receive: every loaded extension's per-session half. */
  private readonly sessionDefs = new Map<string, ExtensionDefinition>();
  private readonly settingsStore: ExtensionSettingsStore;
  /** The tail of each extension's settings writes — one at a time per extension. */
  private readonly settingsWrites = new Map<string, Promise<unknown>>();

  constructor(options: { readonly directory: string; readonly dataDir: string; readonly settings: ExtensionSettingsStore; readonly bridge: ExtensionHostBridge }) {
    this.loader = new ExtensionLoader({ directory: options.directory });
    this.dataRoot = resolve(options.dataDir);
    this.settingsStore = options.settings;
    this.bridge = options.bridge;
  }

  /** Every extension folder, with its trust/load state and — when it declares them — its settings. */
  async list(): Promise<ExtensionStatus[]> {
    const out: ExtensionStatus[] = [];
    for (const { status, manifest } of await this.loader.scanAll()) {
      const settings = manifest === undefined ? undefined : await this.settingsView(manifest);
      out.push(settings === undefined ? status : { ...status, settings });
    }
    return out;
  }

  /**
   * One extension's settings: the schema its manifest declares, the value it reads (stored, over
   * the defaults) and the issues found reading it. `undefined` when it declares none. Works for an
   * extension that is not loaded or not approved — only its manifest is read.
   */
  async getSettings(id: string): Promise<ExtensionSettingsView | undefined> {
    return this.settingsView(await this.loader.manifest(id));
  }

  /**
   * Replace one extension's settings. The value is checked against its schema first — on any issue
   * this throws `ExtensionSettingsInvalidError` and stores nothing. Once stored, a loaded extension
   * is reloaded the coordinated way (its sessions meet at their run boundary; none is
   * interrupted), so its `harness` half runs again against the new value. One write at a time per
   * extension. An extension not loaded just keeps the value for its next load.
   */
  async setSettings(id: string, value: unknown, options: { readonly timeoutMs?: number } = {}): Promise<void> {
    const previous = this.settingsWrites.get(id) ?? Promise.resolve();
    const write = previous.catch(() => undefined).then(async () => {
      const schema = (await this.loader.manifest(id)).settings;
      if (schema === undefined) throw new Error(`extension "${id}" declares no settings`);
      const issues = validateSettings(schema, value);
      if (issues.length > 0) throw new ExtensionSettingsInvalidError(id, issues);
      await this.settingsStore.put(id, value);
      const record = this.loaded.get(id);
      if (record !== undefined) await this.register(id, record.definition, options);
    });
    this.settingsWrites.set(id, write);
    try {
      await write;
    } finally {
      if (this.settingsWrites.get(id) === write) this.settingsWrites.delete(id);
    }
  }

  /** What every new session is born with. Wire into the harness's extension evaluation. */
  sessionDefinitions(): ExtensionDefinition[] {
    return [...this.sessionDefs.values()];
  }

  /**
   * Load (and approve) one extension — a USER action, like `ExtensionLoader.load`. Runs the
   * definition's `harness` (if any) and publishes the result as its service, then hands the
   * definition to future sessions. Loading an already-loaded extension reloads it: every
   * session holding it meets at its run boundary, the per-session half is swapped (and the
   * service replaced), and everyone resumes — the same act whether or not there is a `harness`.
   */
  async load(id: string, options: { readonly timeoutMs?: number } = {}): Promise<void> {
    const definition = await this.loader.load(id);
    // Shape and `uses` live on the definition, so they are readable only after the import; a
    // bad definition or a missing provider revokes the approval the import just recorded, so a
    // failed load leaves nothing behind. Same rule for both kinds: load providers first.
    for (const name of definition.uses ?? []) {
      if (!this.bridge.services.has(name)) {
        await this.loader.unload(id);
        throw new Error(`extension "${id}" uses service "${name}", which is not registered — load the extension that provides it first`);
      }
    }
    await this.register(id, definition, options);
  }

  /** Alias of `load` — the manager's load already swaps a live extension coordinated. */
  reload(id: string, options: { readonly timeoutMs?: number } = {}): Promise<void> {
    return this.load(id, options);
  }

  /**
   * Unload an extension. A `harness`-bearing one is refused while any session still runs an
   * extension that `uses` its service — named, so the caller knows what to detach. Its own
   * per-session half does not block (it is removed as part of the unload).
   */
  async unload(id: string): Promise<void> {
    const record = this.loaded.get(id);
    if (record === undefined) {
      // Never loaded: just revoke whatever approval is on file.
      await this.loader.unload(id);
      return;
    }
    const consumers = this.consumersOf(id);
    if (consumers.length > 0) {
      throw new Error(
        `cannot unload extension "${id}": service still consumed by ${consumers.join(", ")} — detach those first`,
      );
    }
    // Own per-session half: detach everywhere (each session applies it at its own boundary — a
    // pure removal needs no barrier; there is no two-version coexistence to prevent).
    for (const session of this.bridge.sessions()) {
      if (session.attachedExtensionIds().includes(id)) await session.detachExtension(id);
    }
    this.sessionDefs.delete(id);
    if (record.hasService) await this.bridge.services.unregister(id);
    this.loaded.delete(id);
    await this.loader.unload(id);
  }

  // ==========================================================================
  // Internals
  // ==========================================================================

  private async register(id: string, definition: ExtensionDefinition, options: { readonly timeoutMs?: number }): Promise<void> {
    const staged = await this.stage(definition);
    const previous = this.loaded.get(id);
    const record: LoadedRecord = { hasService: staged.service !== undefined, definition };
    if (previous === undefined) {
      // First load: register the service, then hand the session half to future sessions.
      // Already-open sessions are not touched (a reload only re-attaches to sessions that hold
      // the half) — attach it explicitly where an open session should get it.
      if (staged.service !== undefined) {
        this.bridge.services.register(staged.service.name, staged.service.instance, staged.service.options);
      }
      this.sessionDefs.set(id, staged.sessionDef);
      this.loaded.set(id, record);
      return;
    }
    // Reload: one coordinated act — barrier on the session half, swap half + service(s) in the
    // quiet moment. Version skew between the halves is structurally impossible.
    await this.bridge.withBarrier([id], options.timeoutMs ?? DEFAULT_BARRIER_TIMEOUT_MS, async (held) => {
        for (const session of held()) {
          if (session.attachedExtensionIds().includes(id)) await session.detachExtension(id);
        }
        if (staged.service !== undefined) {
          if (this.bridge.services.has(id)) await this.bridge.services.replace(id, staged.service.instance);
          else this.bridge.services.register(staged.service.name, staged.service.instance, staged.service.options);
        } else if (previous.hasService) {
          await this.bridge.services.unregister(id);
        }
        this.sessionDefs.set(id, staged.sessionDef);
      for (const session of held()) {
        await session.attachExtension(staged.sessionDef);
      }
    });
    this.loaded.set(id, record);
  }

  /** Run `harness` with a staging host: the service is COLLECTED, not registered, so a throwing
   *  `harness` publishes nothing. Services default to replaceable — reload is their point. */
  private async stage(definition: ExtensionDefinition): Promise<StagedDefinition> {
    // The data folder exists before `harness` runs, so the extension can use it right away.
    const dataDir = join(this.dataRoot, definition.id);
    if (definition.harness !== undefined) await mkdir(dataDir, { recursive: true });
    const settings = await this.settingsView(await this.loader.manifest(definition.id));
    for (const issue of settings?.issues ?? []) {
      this.bridge.warn(`[extension ${definition.id}] setting ${issue.path !== "" ? `"${issue.path}"` : "(root)"} ${issue.message}`);
    }
    return stageDefinition(definition, {
      ...(settings !== undefined ? { settings: deepFreeze(settings.value) } : {}),
      defaultReplaceable: true,
      dir: await this.loader.manifestDir(definition.id),
      dataDir,
      createSession: (sessionOptions) => this.bridge.createSession(sessionOptions, definition.id),
      onSessionDeleted: this.bridge.onSessionDeleted,
      sessionState: this.bridge.sessionState,
      resumeSession: (id) => this.bridge.resumeSession(id, definition.id),
      readSessionMessages: (id, pageOptions) => this.bridge.readSessionMessages(id, pageOptions),
      service: (name) => this.bridge.services.handle(name),
      warn: (message) => this.bridge.warn(message),
    });
  }

  /** The settings an extension reads, from its manifest and the store; `undefined` when it
   *  declares none. A store that cannot be read is reported, and the defaults are used. */
  private async settingsView(manifest: ExtensionManifest): Promise<ExtensionSettingsView | undefined> {
    const schema = manifest.settings;
    if (schema === undefined) return undefined;
    let stored: unknown;
    const issues: SettingsIssue[] = [];
    try {
      stored = await this.settingsStore.get(manifest.id);
    } catch (error) {
      issues.push({ path: "", message: `the stored settings could not be read (${error instanceof Error ? error.message : String(error)}); using the defaults` });
    }
    const resolved = resolveSettings(schema, stored);
    return { schema, value: resolved.value, issues: [...issues, ...resolved.issues] };
  }

  /** Sessions still running an extension that `uses` `id`'s service — read off the attached
   *  definitions themselves, so by-value and file consumers count alike. No graph walk: the
   *  graph is depth 1. */
  private consumersOf(id: string): string[] {
    const found: string[] = [];
    for (const session of this.bridge.sessions()) {
      for (const attached of session.attachedExtensions()) {
        if (attached.uses.includes(id)) found.push(`"${attached.id}" (session ${session.id})`);
      }
    }
    return found;
  }
}
