/**
 * A local `defineTool` with the same shape as operon-agents-core's, kept here so this package
 * VALUE-imports nothing from the framework: a file-extension bundle of it must not drag the core
 * barrel (and its native transitive deps) into the bundle. `Tool` and friends are types only.
 */
import { z, type ZodType } from "zod";
import type { Tool, ToolPlan, ToolResolveContext, ToolResult } from "operon-agents-core";
import type { AgentRef } from "./directory.ts";

export interface ToolDef<S extends ZodType> {
  readonly name: string;
  readonly description: string;
  readonly parameters: S;
  readonly resolve: (args: z.infer<S>, ctx: ToolResolveContext) => ToolPlan | Promise<ToolPlan>;
}

/** Build a full-control tool: zod params → JSON Schema, parsed args → `resolve` → the plan. */
export function defineTool<S extends ZodType>(def: ToolDef<S>): Tool {
  const parameters = z.toJSONSchema(def.parameters) as Record<string, unknown>;
  return {
    schema: { name: def.name, description: def.description, parameters },
    resolve(rawArgs, ctx) {
      return def.resolve(def.parameters.parse(rawArgs) as z.infer<S>, ctx);
    },
  };
}

export function text(body: string, details?: Record<string, unknown>, isError = false): ToolResult {
  return { content: [{ type: "text", text: body }], ...(details !== undefined ? { details } : {}), ...(isError ? { isError } : {}) };
}

/** One roster line. `id` rides along whenever it differs from the name shown, for exact addressing. */
export function peerRow(ref: AgentRef, name: string = ref.name ?? ref.agentId): Record<string, unknown> {
  return {
    name,
    ...(name !== ref.agentId ? { id: ref.agentId } : {}),
    type: ref.type,
    status: ref.status,
    ...(ref.description !== undefined ? { description: ref.description } : {}),
    ...(ref.labels !== undefined && ref.labels.length > 0 ? { teams: ref.labels } : {}),
  };
}
