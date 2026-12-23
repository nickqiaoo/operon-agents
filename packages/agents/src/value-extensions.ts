import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "operon-agents-core";
import { HarnessConfigError } from "./errors.ts";
import { stageDefinition, type ExtensionDefinition, type ExtensionHostBridge, type StagedDefinition } from "./extensions/index.ts";

/** Rendezvous budget for `replace` when the caller names none. */
const DEFAULT_REPLACE_TIMEOUT_MS = 30_000;

export interface ReplaceExtensionOptions {
  /** Host-registered services to swap in the same quiet moment, by name. */
  readonly services?: Readonly<Record<string, unknown>>;
  /** Rendezvous budget; on expiry the replace fails and nothing changed. Default 30s. */
  readonly timeoutMs?: number;
  readonly drainTimeoutMs?: number;
}

/**
 * The extensions given by value (`createHarness({ extensions })`): their definitions, and the
 * services their `harness` halves published. A `harness` half is always STAGED first — run, its
 * result collected — and published after, so one that throws has published nothing.
 */
export class ValueExtensions {
  private readonly bridge: ExtensionHostBridge;
  private readonly dataRoot: string | undefined;
  /** In registration order, and rewritten in place by `replace`, so sessions born after a swap are
   *  born with the new code — the skew the barrier exists to prevent. */
  private readonly current = new Map<string, ExtensionDefinition>();
  /** Service ids published by `harness` halves, in creation order. */
  private readonly published: string[] = [];
  /** The extension whose `harness` is running right now — its `createSession` must refuse. */
  private staging: string | undefined;

  constructor(definitions: readonly ExtensionDefinition[], bridge: ExtensionHostBridge, dataRoot: string | undefined) {
    this.bridge = bridge;
    this.dataRoot = dataRoot;
    for (const definition of definitions) {
      if (this.current.has(definition.id)) throw new HarnessConfigError(`duplicate by-value extension id "${definition.id}" in createHarness({ extensions })`);
      this.current.set(definition.id, definition);
    }
  }

  /** What every newborn session mounts. */
  definitions(): readonly ExtensionDefinition[] {
    return [...this.current.values()];
  }

  /**
   * Run every `harness` half, in order, and register each result as a service under the
   * extension's `id`. A definition's `uses` is checked first: a consumer comes after its provider.
   * Synchronous as long as every `harness` is, so `createHarness` returns with a synchronous
   * extension's service already registered; the first async one turns the rest into a promise.
   */
  start(): Promise<void> {
    const run = (definition: ExtensionDefinition): void | Promise<void> => {
      for (const name of definition.uses ?? []) {
        if (!this.bridge.services.has(name)) {
          throw new HarnessConfigError(`extension "${definition.id}" uses service "${name}", which is not registered — list its provider earlier in createHarness({ extensions }) (or register it in services)`);
        }
      }
      if (definition.harness === undefined) return;
      const staged = this.stage(definition);
      if (staged instanceof Promise) return staged.then((result) => this.register(result));
      this.register(staged);
    };
    let chain: Promise<void> | undefined;
    for (const definition of this.current.values()) {
      if (chain === undefined) chain = run(definition) ?? undefined;
      else chain = chain.then(() => run(definition));
    }
    return chain ?? Promise.resolve();
  }

  /** See `Harness.replaceExtension`. `ready` settles once {@link start} has. */
  async replace(definitions: readonly ExtensionDefinition[], options: ReplaceExtensionOptions, ready: Promise<void>): Promise<void> {
    if (definitions.length === 0) {
      throw new HarnessConfigError("replaceExtension needs at least one definition — to swap a service alone, use harness.services.replace");
    }
    for (const definition of definitions) {
      if (!this.current.has(definition.id)) {
        throw new HarnessConfigError(`cannot replace extension "${definition.id}": it is not registered on this harness by value — pass it in createHarness({ extensions }), or use harness.extensions.reload("${definition.id}") for a file extension`);
      }
    }
    // A `harness` half still publishing would race the swap.
    await ready;
    const { services } = this.bridge;
    const drain = options.drainTimeoutMs !== undefined ? { drainTimeoutMs: options.drainTimeoutMs } : {};
    // Every new `harness` runs BEFORE the barrier, so one that throws leaves the world untouched:
    // no session detached, no service swapped.
    const staged = new Map<string, StagedDefinition>();
    const landed = new Set<string>();
    const ids = definitions.map((definition) => definition.id);
    try {
      for (const definition of definitions) {
        if (definition.harness !== undefined) staged.set(definition.id, await this.stage(definition));
      }
      await this.bridge.withBarrier(ids, options.timeoutMs ?? DEFAULT_REPLACE_TIMEOUT_MS, async (held) => {
        // Globally quiet. These two statements are ONE synchronous act: from here on newborn
        // sessions are born with the new definitions, and `targets` is exactly the set still
        // holding an old one — so nobody is swapped twice and nobody is missed.
        const targets = held()
          .map((session) => ({ session, held: ids.filter((id) => session.attachedExtensionIds().includes(id)) }))
          .filter((target) => target.held.length > 0);
        for (const definition of definitions) this.current.set(definition.id, definition);

        // Old halves out first: their `session.end` runs against the old shape.
        for (const target of targets) {
          for (const id of target.held) await target.session.detachExtension(id);
        }
        for (const [name, instance] of Object.entries(options.services ?? {})) await services.replace(name, instance, drain);
        for (const { id } of definitions) {
          await this.publish(id, staged.get(id), drain);
          landed.add(id);
        }
        // New halves in: their `session.start` runs against the new shape.
        const active = new Set(this.bridge.sessions().map((session) => session.id));
        for (const target of targets) {
          if (!active.has(target.session.id)) continue; // closed while the barrier held
          for (const id of target.held) await target.session.attachExtension(this.current.get(id)!);
        }
      });
    } catch (error) {
      // What was staged and never published would leak whatever it opened.
      for (const [id, entry] of staged) {
        if (!landed.has(id) && entry.service !== undefined) await this.dispose(id, entry.service.instance);
      }
      throw error;
    }
  }

  /** Unregister the published services, newest first: each is drained, then disposed (default,
   *  the instance's own close()). A failure is logged, never allowed to skip the rest. */
  async close(logger: Logger): Promise<void> {
    for (const name of this.published.splice(0).reverse()) {
      try {
        await this.bridge.services.unregister(name);
      } catch (error) {
        logger.log("warn", `service "${name}" unregister failed during harness close`, { service: name, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  /** Run one `harness` half against a staging host. Stays synchronous when `harness` is. */
  private stage(definition: ExtensionDefinition): StagedDefinition | Promise<StagedDefinition> {
    const { id } = definition;
    const { bridge } = this;
    // The data folder exists before `harness` runs (synchronously: `harness` may be too).
    const dataDir = this.dataRoot !== undefined ? join(this.dataRoot, id) : undefined;
    if (dataDir !== undefined) mkdirSync(dataDir, { recursive: true });
    this.staging = id;
    const finished = (): void => { this.staging = undefined; };
    try {
      const staged = stageDefinition(definition, {
        defaultReplaceable: false,
        ...(dataDir !== undefined ? { dataDir } : {}),
        createSession: async (options) => {
          if (this.staging !== undefined) {
            throw new Error(`extension "${this.staging}": createSession is not available inside create() — open sessions later, from setup, a tool, or an event`);
          }
          return bridge.createSession(options, id);
        },
        resumeSession: (sessionId) => bridge.resumeSession(sessionId, id),
        readSessionMessages: bridge.readSessionMessages,
        onSessionDeleted: bridge.onSessionDeleted,
        sessionState: bridge.sessionState,
        service: (name) => bridge.services.handle(name),
        warn: bridge.warn,
      });
      if (staged instanceof Promise) return staged.finally(finished);
      finished();
      return staged;
    } catch (error) {
      finished();
      throw error;
    }
  }

  private register(staged: StagedDefinition): void {
    if (staged.service === undefined) return;
    const { name, instance, options } = staged.service;
    this.bridge.services.register(name, instance, options);
    this.published.push(name);
  }

  /**
   * The service half of one replaced extension. `replace` rather than unregister + register, so
   * consumers this barrier never gated — other extensions holding a `uses` handle — see no gap;
   * `force` because the owner is being replaced along with it.
   */
  private async publish(id: string, staged: StagedDefinition | undefined, drain: { readonly drainTimeoutMs?: number }): Promise<void> {
    const previous = this.published.indexOf(id);
    if (staged?.service === undefined) {
      // The new version dropped its `harness` half: its service goes away with it.
      if (previous < 0) return;
      await this.bridge.services.unregister(id, drain);
      this.published.splice(previous, 1);
    } else if (previous >= 0) {
      await this.bridge.services.replace(id, staged.service.instance, { force: true, ...drain });
    } else {
      this.register(staged);
    }
  }

  private async dispose(id: string, instance: unknown): Promise<void> {
    try {
      const close = (instance as { close?: unknown } | null | undefined)?.close;
      if (typeof close === "function") await (close as () => void | Promise<void>).call(instance);
    } catch (error) {
      this.bridge.warn(`extension "${id}": disposing the unpublished harness() result failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
