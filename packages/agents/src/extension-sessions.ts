import { SESSION_MODEL_KEY, SessionRepositoryNotFoundError, type ModelManager } from "operon-agents-core";
import { HarnessConfigError } from "./errors.ts";
import type { ExtensionHost, ExtensionHostContext, ExtensionInheritedSetting, ServiceRegistry } from "./extensions/index.ts";
import type { CreateSessionOptions } from "./harness-options.ts";
import type { HarnessSession } from "./harness-session.ts";
import { readStoredSetup, type SessionSource } from "./session-setup.ts";
import type { SessionManager, SessionRegistry } from "./session-manager.ts";

/** What the `harness` half may say about a session it creates. */
const HARNESS_CREATE_KEYS = ["workDir", "ownerKey", "title", "config", "from", "inherit"];
/** The `session` half acts from one session, whose directory and owner the new one takes. */
const SESSION_CREATE_KEYS = ["title", "config"];
/** What `createSession({ from, inherit })` can copy from its source. */
const INHERITABLE: readonly ExtensionInheritedSetting[] = ["model"];

/** An extension's options are checked: a key nobody reads is an error, never silently dropped. */
function assertKnownKeys(call: string, options: object | undefined, known: readonly string[]): void {
  const unknown = Object.keys(options ?? {}).filter((key) => !known.includes(key));
  if (unknown.length === 0) return;
  throw new HarnessConfigError(`${call} from an extension got unknown option${unknown.length > 1 ? "s" : ""} ${unknown.map((key) => `"${key}"`).join(", ")}; per-extension parameters go in config.extensions`);
}

interface ExtensionSessionsHost<TContext> {
  readonly registry: SessionRegistry<TContext>;
  readonly sessions: SessionManager<TContext>;
  readonly services: ServiceRegistry;
  readonly modelManager: ModelManager;
}

/** The sessions an extension opens, from either of its halves. */
export class ExtensionSessions<TContext> {
  private readonly host: ExtensionSessionsHost<TContext>;

  constructor(host: ExtensionSessionsHost<TContext>) {
    this.host = host;
  }

  /**
   * `createSession` from an extension's `harness` half. `from` names the session the new one is
   * created on behalf of (a lead spawning a teammate): like a session-side `createSession`, the
   * new session takes that one's directory and owner, and what that one needed live must be
   * provided for it too.
   */
  async create(options: Parameters<ExtensionHostContext["createSession"]>[0], extensionId: string): Promise<HarnessSession<TContext>> {
    assertKnownKeys("createSession", options, HARNESS_CREATE_KEYS);
    const { from, inherit, ...rest } = options ?? {};
    if (from !== undefined && typeof from !== "string") throw new HarnessConfigError("createSession from an extension: `from` is the id of the session it is created on behalf of");
    if (inherit !== undefined) {
      if (!Array.isArray(inherit) || inherit.some((key) => !INHERITABLE.includes(key))) {
        throw new HarnessConfigError(`createSession from an extension: \`inherit\` lists settings to copy from \`from\` — any of ${INHERITABLE.map((key) => `"${key}"`).join(", ")}`);
      }
      if (from === undefined) throw new HarnessConfigError("createSession from an extension: `inherit` copies from the `from` session, so it needs one");
    }
    const source = from === undefined ? undefined : await this.sourceOf(from);
    let created: CreateSessionOptions<TContext> = rest;
    if (from !== undefined && inherit?.includes("model") === true && rest.config?.model === undefined) {
      const model = await this.currentModelOf(from);
      if (model !== undefined) created = { ...rest, config: { ...rest.config, model } };
    }
    return this.host.registry.create({ ...created, origin: { kind: "extension", extensionId } }, source);
  }

  /**
   * The harness-tier reach handed to one session's extensions. Bound to `sessionId`, so `fork()`
   * forks THAT session. The session itself is looked up on use: this is built while it is still
   * being constructed.
   */
  hostFor(sessionId: string, ownerKey?: string): ExtensionHost {
    const { registry, sessions, services, modelManager } = this.host;
    return {
      sessionId, ownerKey,
      createSession: async (options, extensionId = "unknown") => {
        assertKnownKeys("createSession", options, SESSION_CREATE_KEYS);
        return registry.create({ ...options, origin: { kind: "extension", extensionId } }, await this.sourceOf(sessionId));
      },
      forkSession: async (options, extensionId = "unknown") => {
        assertKnownKeys("forkSession", options, SESSION_CREATE_KEYS);
        return sessions.fork(sessionId, { ...options, origin: { kind: "extension", extensionId } });
      },
      resumeSession: (id, extensionId = "unknown") => registry.resume(id, { origin: { kind: "extension", extensionId } }, ownerKey),
      listSessions: () => (ownerKey === undefined ? sessions : sessions.for(ownerKey)).list(),
      registerProvider: (provider) => { modelManager.models.setProvider(provider); },
      unregisterProvider: (id) => { modelManager.models.deleteProvider(id); },
      services: {
        has: (name) => services.has(name),
        handle: <T = unknown>(name: string): T => services.handle<T>(name),
      },
      isIdle: () => registry.active.get(sessionId)?.status.state !== "running",
      // Taking and immediately releasing the run lock IS the wait: it can only be acquired once
      // the in-flight run has finished.
      waitForIdle: async () => { await registry.active.get(sessionId)?.core.withRunLock(async () => undefined); },
    };
  }

  /** The model a session runs on right now, by name: the loaded instance's setting (a runtime
   *  `setModel` included), or — when it is not loaded here — the one stored with it. `undefined`
   *  when it runs on the harness default or on a model given as a live object. */
  private async currentModelOf(sessionId: string): Promise<string | undefined> {
    const live = this.host.registry.active.get(sessionId);
    const model = live !== undefined
      ? live.modelSetting
      : await (await (await this.host.registry.repository()).open(sessionId))?.store.getState(SESSION_MODEL_KEY);
    return typeof model === "string" ? model : undefined;
  }

  /** The session an extension is acting from: the loaded instance, or what is stored with it. */
  private async sourceOf(sessionId: string): Promise<SessionSource> {
    const live = this.host.registry.active.get(sessionId);
    if (live !== undefined) return { id: live.id, workDir: live.workDir, ownerKey: live.ownerKey, requires: live.requires };
    const repository = await this.host.registry.repository();
    const [summary, handle] = await Promise.all([repository.get(sessionId), repository.open(sessionId)]);
    if (summary === undefined || handle === undefined) throw new SessionRepositoryNotFoundError(sessionId);
    return { id: sessionId, workDir: handle.workDir, ownerKey: summary.ownerKey, requires: (await readStoredSetup(sessionId, handle.store)).requires };
  }
}
