/**
 * A local `defineTool` with the same shape as operon-agents-core's, kept here so this package
 * VALUE-imports nothing from the framework: a file-extension bundle of it must not drag the core
 * barrel (and its native transitive deps) into the bundle. `Tool` and friends are types only.
 */
import { z } from "zod";
import type { ZodType } from "zod";
import type { Tool, ToolPlan, ToolResolveContext, ToolResult } from "operon-agents-core";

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
