/** Path and file checks shared by the readers of a plugin's own files. */
import path from "node:path";
import type { Environment } from "../tool/environment.ts";

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isWithin(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export async function isKind(environment: Environment, p: string, kind: "file" | "dir"): Promise<boolean> {
  try {
    return (await environment.files.getInfo(p)).kind === kind;
  } catch {
    return false;
  }
}
