import type { HookDef } from "../capabilities/user-hooks/types.ts";
import type { PermissionMode, PermissionRule } from "../permission/types.ts";
import { hookDefsFromConfig } from "../plugins/hooks.ts";
import { mergeConfigs } from "./merge.ts";
import { Flags } from "./flags.ts";
import { type AgentFrameworkConfig, parseConfig, type ThinkingConfig } from "./schema.ts";

export interface ConfigResolver {
  resolve(): Promise<AgentFrameworkConfig>;
}

export function objectResolver(config: unknown): ConfigResolver {
  return { resolve: async () => parseConfig(config) };
}

export function layeredResolver(...layers: Partial<AgentFrameworkConfig>[]): ConfigResolver {
  return { resolve: async () => parseConfig(mergeConfigs(...layers)) };
}

export interface AutoApprovalOptions {
  readonly allow: readonly string[];
  readonly softDeny: readonly string[];
  readonly hardDeny: readonly string[];
  /** @deprecated read as `softDeny`. */
  readonly deny: readonly string[];
  readonly environment: readonly string[];
  readonly twoStageMode?: "both" | "fast" | "thinking";
}

export interface CoreOptions {
  readonly permission: {
    readonly mode?: PermissionMode;
    readonly rules: readonly PermissionRule[];
    readonly autoApproval?: AutoApprovalOptions;
  };
  readonly loopControl: {
    readonly maxStepsPerTurn?: number;
    readonly maxRetriesPerStep?: number;
    readonly maxTurns?: number;
  };
  readonly flags: Flags;
  readonly thinking?: ThinkingConfig;
  /** Plugin marketplace registry locations (URLs / paths) the product may browse. */
  readonly pluginMarketplaces: readonly string[];
  /** User hooks from `config.hooks` (unknown events dropped). */
  readonly hooks: readonly HookDef[];
  readonly config: AgentFrameworkConfig;
}

export function toCoreOptions(config: AgentFrameworkConfig): CoreOptions {
  const autoApproval = config.permission.autoApproval;
  return {
    permission: {
      mode: config.permission.mode,
      rules: config.permission.rules,
      ...(autoApproval
        ? {
            autoApproval: {
              allow: autoApproval.allow,
              softDeny: autoApproval.softDeny,
              hardDeny: autoApproval.hardDeny,
              deny: autoApproval.deny,
              environment: autoApproval.environment,
              twoStageMode: autoApproval.twoStageMode,
            },
          }
        : {}),
    },
    loopControl: {
      maxStepsPerTurn: config.loopControl.maxStepsPerTurn,
      maxRetriesPerStep: config.loopControl.maxRetriesPerStep,
      maxTurns: config.loopControl.maxTurns,
    },
    flags: new Flags(config.flags),
    thinking: config.thinking,
    pluginMarketplaces: config.pluginMarketplaces,
    hooks: hookDefsFromConfig(config.hooks),
    config,
  };
}

export async function resolveCoreOptions(resolver: ConfigResolver): Promise<CoreOptions> {
  return toCoreOptions(await resolver.resolve());
}
