import { z } from "zod";
import { invalidEnvironmentName } from "../tool/environment-table.ts";
import { permissionPatternError } from "./matches-rule.ts";

export const PermissionRuleScopeSchema = z.enum(["turn-override", "session-runtime", "project", "user"]);

function validatedString(validate: (value: string) => string | undefined) {
  return z.string().superRefine((value, ctx) => {
    const message = validate(value);
    if (message !== undefined) ctx.addIssue({ code: "custom", message });
  });
}

export const PermissionRuleConfigSchema = z.strictObject({
  decision: z.enum(["allow", "deny", "ask"]),
  scope: PermissionRuleScopeSchema,
  pattern: validatedString(permissionPatternError),
  reason: z.string().optional(),
  /** Unscoped rules apply only to the root environment. */
  environment: validatedString(invalidEnvironmentName).optional(),
});

export type PermissionRuleConfig = z.infer<typeof PermissionRuleConfigSchema>;
export type PermissionRuleScope = PermissionRuleConfig["scope"];
