import type { ZodType, infer as Infer } from "zod";

const MAX_PASSES = 4;

/**
 * Validate a model's arguments, forgiving the slips whose intent is unambiguous: `null` for a field
 * left out, a number or boolean in quotes, one value where a list was asked for, a list or object
 * sent as JSON text. Models of every size make these, and an error costs a whole step to correct.
 *
 * Strict validation always comes first, so nothing valid is ever touched, and its complaints say
 * where to look. What comes out has passed the same schema in full. If the repair does not get
 * there, the model reads the complaint about what it actually sent.
 */
export function parseToolArgs<S extends ZodType>(schema: S, raw: unknown): Infer<S> {
  let result = schema.safeParse(raw);
  if (result.success) return result.data as Infer<S>;
  const { error } = result;
  let args = raw;
  // A list just unwrapped or wrapped can hold elements in need of the same.
  for (let pass = 0; pass < MAX_PASSES && !result.success; pass++) {
    const before = args;
    for (const issue of result.error.issues) {
      if (issue.path.length === 0 && args === null) args = {};
      else args = replaceAt(args, issue.path, (value) => repaired(value, "expected" in issue ? String(issue.expected) : undefined));
    }
    if (args === before) break;
    result = schema.safeParse(args);
  }
  if (!result.success) throw error;
  return result.data as Infer<S>;
}

/** `undefined`: leave the field out. The value itself: nothing to repair. */
function repaired(value: unknown, expected: string | undefined): unknown {
  if (value === null) return undefined;
  const text = typeof value === "string" ? value.trim() : undefined;
  switch (expected) {
    case "number":
    case "int":
      return text !== undefined && /^[+-]?\d+(\.\d+)?$/.test(text) ? Number(text) : value;
    case "boolean":
      return text === "true" ? true : text === "false" ? false : value;
    case "string":
      return typeof value === "number" ? String(value) : value;
    case "object":
    case "record":
      return text?.startsWith("{") ? json(text) ?? value : value;
    case "array":
      if (value === undefined) return value;
      return (text?.startsWith("[") ? json(text) : undefined) ?? [value];
    default:
      return value;
  }
}

function json(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

/** Copies along the path only. The raw arguments stay as the model sent them: they are history. */
function replaceAt(target: unknown, path: readonly PropertyKey[], change: (value: unknown) => unknown): unknown {
  if (path.length === 0) return change(target) ?? target;
  if (typeof target !== "object" || target === null) return target;
  const [key, ...rest] = path as [string, ...string[]];
  const current = Object.hasOwn(target, key) ? (target as Record<string, unknown>)[key] : undefined;
  const next = rest.length > 0 ? replaceAt(current, rest, change) : change(current);
  if (next === current) return target;
  if (Array.isArray(target)) return next === undefined ? target : target.with(Number(key), next);
  if (next !== undefined) return { ...target, [key]: next };
  const { [key]: _omitted, ...others } = target as Record<string, unknown>;
  return others;
}
