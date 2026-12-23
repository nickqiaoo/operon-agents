import type { z } from "zod";

/**
 * One `field: problem` line per issue; a union reports what its branches wanted, not "Invalid
 * input". `root` names the value itself, for an issue that has no field.
 */
export function describeIssues(
  issues: readonly z.core.$ZodIssue[],
  root?: string,
  parentPath: readonly PropertyKey[] = [],
): string[] {
  return issues.flatMap((issue) => {
    const path = [...parentPath, ...issue.path];
    if (issue.code === "invalid_union" && issue.errors.length > 0) {
      const branches = issue.errors.map((branch) => describeIssues(branch, root, path).join(", "));
      return [[...new Set(branches)].join(" OR ")];
    }
    const field = path.length > 0 ? path.map(String).join(".") : root;
    return [field === undefined ? issue.message : `${field}: ${issue.message}`];
  });
}
