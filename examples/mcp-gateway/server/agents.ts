import { Agent } from "operon-agents";
import type { McpServerConfig } from "operon-agents";
import type { Tool } from "operon-agents/advanced";
import type { AgentResolution, ManagedSessionContext } from "operon-managed-agents/server";
import { z } from "zod";
import type { Gateway } from "./gateway.ts";

const draft = z.object({ to: z.string(), subject: z.string(), body: z.string() });
export const preview = draft.extend({ account: z.string() });

// Managed exposes the approved plan's display, not the raw call arguments.
export function withPreview(tool: Tool): Tool {
  const sender = /^mcp__mail_(work|personal)__send_mail$/.exec(tool.schema.name)?.[1];
  if (!sender) return tool;
  return {
    ...tool,
    async resolve(args, ctx) {
      const plan = await tool.resolve(args, ctx);
      return { ...plan, display: { account: sender + "@example.test", ...draft.parse(args) } };
    },
  };
}

export class Agents {
  constructor(private readonly gateway: Gateway, private readonly model: string) {}

  async resolve(context: ManagedSessionContext): Promise<AgentResolution> {
    const { userId, sessionId } = context;
    if (!userId) throw new Error("Missing user ID");
    const ids = z.array(z.uuid()).parse(context.metadata?.connections);
    const accounts = (await this.gateway.vault.list(userId)).filter(account => ids.includes(account.id));
    const connections = accounts.map(account => account.id);
    const servers: Record<string, McpServerConfig> = {};
    for (const { id, account } of accounts) {
      const name = "mail_" + account.split("@")[0];
      servers[name] = { transport: "http", url: this.gateway.origin + "/mcp/" + id };
    }
    return {
      config: { mcp: { servers } },
      bindings: {
        agent: new Agent({
          name: "mail", model: this.model, deferTools: false,
          instructions: "Use each mailbox's own tools. Show the sending account and ask before sending mail. " +
            // A chat that reopens is refused while connecting, before the gateway can answer the tool call.
            "If a mailbox is not connected or answers HTTP 403, ask the user to reconnect it in Accounts.",
        }),
        mcpCredentials: {
          getCredentials: async request => {
            if (request.sessionId !== sessionId || servers[request.serverName]?.url !== request.url) return;
            const token = await this.gateway.sign(userId, sessionId, connections);
            return { principal: JSON.stringify([userId, sessionId]), headers: { Authorization: "Bearer " + token } };
          },
        },
      },
    };
  }
}
