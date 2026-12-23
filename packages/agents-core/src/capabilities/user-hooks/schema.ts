import { z } from "zod";

const hookBase = z.object({
  event: z.string(),
  matcher: z.string().optional(),
  async: z.boolean().optional(),
  once: z.boolean().optional(),
  if: z.string().min(1).optional(),
  onFailure: z.enum(["continue", "block"]).optional(),
  protocol: z.literal("claude").optional(),
  timeout: z.number().int().positive().optional(),
  /** Multi-environment sessions: fire only for tool calls in these environments. */
  environments: z.array(z.string()).optional(),
});

export const HookDefConfigSchema = z.union([
  hookBase.extend({ type: z.literal("command").optional(), command: z.string().trim().min(1) }),
  hookBase.extend({ type: z.literal("http"), url: z.string().url(), headers: z.record(z.string(), z.string()).optional(), allowedEnvVars: z.array(z.string()).optional() }),
  hookBase.extend({ type: z.enum(["prompt", "agent"]), prompt: z.string().min(1), model: z.string().optional() }),
]);
