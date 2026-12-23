import { createHash } from "node:crypto";
import { isMcpToolName } from "./mcp-naming.ts";
import type { ToolSchema } from "../protocol/index.ts";
import type { Tool } from "./types.ts";

const source = Symbol("catalog.sourceName");
type CatalogTool = Tool & { readonly [source]?: string };

/** The model sees schema.name. Static rules always refer to the provider's name. */
export function withSource(tool: Tool, name: string): CatalogTool {
  return { ...tool, [source]: name };
}

export function sourceNameOf({ tool, toolCall }: { tool?: CatalogTool; toolCall: { name: string } }): string {
  return tool?.[source] ?? toolCall.name;
}

/** A versioned approval remains scoped to the same contract after a wire rename. */
export function mcpContractOf(ctx: { tool?: Tool; toolCall: { name: string } }): string | undefined {
  if (!ctx.tool || !isMcpToolName(sourceNameOf(ctx))) return undefined;
  return describeContract(ctx.tool.schema).fingerprint;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function fingerprint(schema: ToolSchema): string {
  // A loaded MCP description is pinned to its load point. The current wording is
  // used only for new loads. Changing the callable contract still requires an alias.
  return createHash("sha256").update(canonical({
    description: isMcpToolName(schema.name) ? undefined : schema.description,
    parameters: schema.parameters,
    outputSchema: schema.outputSchema,
    executionVersion: schema.executionVersion,
  })).digest("hex");
}

export interface Contract {
  readonly schema: ToolSchema;
  readonly fingerprint: string;
  readonly serialized: string;
}

const contracts = new WeakMap<ToolSchema, Contract>();

function freeze(value: unknown): void {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
}

/** Cache data only. Providers may mutate a schema in place between requests. */
export function describeContract(schema: ToolSchema, prior?: Contract): Contract {
  const previous = contracts.get(schema) ?? prior;
  if (previous?.schema === schema) return previous;
  const serialized = JSON.stringify(schema);
  if (previous?.serialized === serialized) {
    contracts.set(schema, previous);
    return previous;
  }
  const snapshot = structuredClone(schema);
  freeze(snapshot);
  const contract = { schema: snapshot, serialized, fingerprint: fingerprint(snapshot) };
  contracts.set(schema, contract);
  contracts.set(snapshot, contract);
  return contract;
}
