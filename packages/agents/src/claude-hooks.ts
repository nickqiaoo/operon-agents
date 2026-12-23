import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseHooksDocument, type HookEngine, type Logger, type ParsedPluginHooks } from "operon-agents-core";
import { readSettingsFile, watchSettingsFiles } from "./settings-change-detector.ts";

interface SettingsFile extends ParsedPluginHooks {
  readonly digest?: string;
  readonly disabled?: boolean;
}

function parseFile(path: string, contents: string | undefined): SettingsFile {
  if (contents === undefined) return { hooks: [], diagnostics: [] };
  const digest = createHash("sha256").update(contents).digest("hex");
  let settings: unknown;
  try {
    settings = JSON.parse(contents);
  } catch (error) {
    throw new Error(`Invalid JSON in hook settings at ${path}`, { cause: error });
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error(`Invalid hook settings at ${path}`);
  if ("disableAllHooks" in settings) {
    if (typeof settings.disableAllHooks !== "boolean") throw new Error(`Invalid disableAllHooks at ${path}`);
    if (settings.disableAllHooks) return { digest, disabled: true, hooks: [], diagnostics: [] };
  }
  if ("hooks" in settings && settings.hooks === null) throw new Error(`Invalid hooks at ${path}`);
  const parsed = parseHooksDocument("hooks" in settings ? settings.hooks : undefined);
  return {
    digest, hooks: parsed.hooks,
    diagnostics: parsed.diagnostics.map((d) => ({ ...d, message: `${path}: ${d.message}` })),
  };
}

function merge(files: SettingsFile[]): ParsedPluginHooks {
  if (files.some((file) => file.disabled)) return { hooks: [], diagnostics: [] };
  return { hooks: files.flatMap((file) => file.hooks), diagnostics: files.flatMap((file) => file.diagnostics) };
}

async function readFiles(paths: readonly string[], watch: boolean) {
  const files = new Map<string, SettingsFile>();
  for (const entry of paths) {
    const path = entry.startsWith("~/") ? join(homedir(), entry.slice(2)) : resolve(entry);
    if (files.has(path)) continue;
    const file = parseFile(path, await readSettingsFile(path));
    files.set(path, file);
    // While watching, keep all tiers current so removing a disable flag can restore them.
    if (file.disabled && !watch) break;
  }
  return files;
}

/** Read only the hooks section of explicitly trusted Claude settings. Absent tiers are optional. */
export async function loadClaudeHooks(paths: readonly string[]): Promise<ParsedPluginHooks> {
  return merge([...(await readFiles(paths, false)).values()]);
}

function sourceOf(path: string) {
  if (path === join(homedir(), ".claude", "settings.json")) return "user_settings";
  return basename(path) === "settings.local.json" ? "local_settings" : "project_settings";
}

function validate(file: ParsedPluginHooks, logger?: Logger) {
  for (const diagnostic of file.diagnostics) {
    if (diagnostic.severity !== "info") throw new Error(diagnostic.message);
    logger?.log("info", diagnostic.message);
  }
  for (const hook of file.hooks) {
    if (hook.matcher && hook.matcher !== "*") new RegExp(hook.matcher);
  }
}

/** A harness shares file reads. Each open session separately approves and retains each tier. */
export async function createClaudeHookSettings(paths: readonly string[], watch: boolean, logger?: Logger) {
  const latest = await readFiles(paths, watch);
  if (watch) {
    for (const file of latest.values()) validate(file, logger);
  } else {
    const initial = merge([...latest.values()]);
    validate(initial, logger);
    return {
      connect(engine: HookEngine) {
        engine.updateSettingsHooks(initial.hooks);
        return () => {};
      },
    };
  }
  const listeners = new Set<(path: string, file: SettingsFile) => void>();
  let log = logger;
  function failed(path: string, error: unknown) {
    log?.log("warn", `Keeping previous hook settings for ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }

  return {
    watch(logger?: Logger) {
      log = logger ?? log;
      return watchSettingsFiles(latest.keys(), (path, contents) => {
        const file = parseFile(path, contents);
        if (file.digest === latest.get(path)?.digest) return;
        validate(file, log);
        latest.set(path, file);
        for (const listener of listeners) listener(path, file);
      }, failed);
    },
    connect(engine: HookEngine) {
      const accepted = new Map(latest);
      const refresh = () => engine.updateSettingsHooks(merge([...accepted.values()]).hooks);
      refresh();
      const controller = new AbortController();
      const { signal } = controller;
      // Serialize gates within this session. A slow or vetoing session must not stall others.
      let pending = Promise.resolve();
      const change = (path: string, file: SettingsFile) => {
        pending = pending.then(async () => {
          if (signal.aborted || latest.get(path) !== file) return;
          const source = sourceOf(path);
          const result = await engine.evaluate("ConfigChange", {
            matcherValue: source, inputData: { source, file_path: path }, signal,
          });
          if (signal.aborted || latest.get(path) !== file) return;
          if (result.block) {
            log?.log("info", `ConfigChange blocked hook reload for ${path}`);
            return;
          }
          accepted.set(path, file);
          refresh();
        }).catch((error) => failed(path, error));
      };
      listeners.add(change);
      return () => {
        listeners.delete(change);
        controller.abort();
      };
    },
  };
}
