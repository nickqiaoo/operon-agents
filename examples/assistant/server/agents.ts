import { setTimeout as delay } from "node:timers/promises";
import { Agent, defineTool } from "operon-agents";
import { askUserQuestionTool } from "operon-agents/advanced";
import { ManagedInvalidRequestError } from "operon-managed-agents/server";
import type { ManagedSessionContext } from "operon-managed-agents/server";
import { z } from "zod";
import type { Bots } from "./bots.ts";

const flights = defineTool({
  name: "flight_lookup", description: "Search sample flights for Friday.", parameters: z.object({}),
  execute: async (_, ctx) => {
    // Leave time to forward a change to the running agent.
    await delay(12_000, undefined, { signal: ctx.signal });
    return "Sample Friday flights: Beijing to Shanghai at 08:15 and 16:30.";
  },
});

const mail = defineTool({
  name: "send_mail", description: "Simulate sending an email. Requires the user's approval.",
  parameters: z.object({ to: z.string().min(1), body: z.string().min(1) }),
  display: ({ to, body }) => ({ title: "Send demo email to " + to, detail: body }),
  execute: async () => "Demo email sent. No real email was sent.",
});

export class Agents {
  constructor(private readonly bots: Bots, private readonly model: string) { }

  async resolve(context: ManagedSessionContext) {
    const userId = context.userId!;
    const id = context.subagent?.rootSessionId ?? context.sessionId;
    const bot = await this.bots.find(userId, id);
    if (!bot) throw new ManagedInvalidRequestError("Assistant unavailable");
    const speech = defineTool({
      name: "send_to_user", description: "Send the user a concise chat message. All other output is private.",
      parameters: z.object({ text: z.string().trim().min(1).max(8000) }),
      execute: async ({ text }, ctx) => {
        await this.bots.say(userId, id, ctx.invocationId, text);
        return "Message saved.";
      },
    });
    const researcher = new Agent({
      name: "researcher", instructions: "Complete delegated work using sample data. Return a short result to your parent.",
      tools: [flights, askUserQuestionTool],
    });
    const writer = new Agent({
      name: "writer", instructions: "Draft correspondence. Use send_mail for a simulated send only after approval.",
      tools: [mail, askUserQuestionTool],
    });
    return {
      bindings: {
        // A background agent can pause or finish without waking the main conversation.
        release: context.subagent ? () => { this.bots.changes.emit(id); } : undefined,
        agent: new Agent({
          name: "assistant", model: this.model, instructions: [
            "You are " + bot.name + ". " + bot.role,
            "Flight data and mail delivery are simulated. Never claim to have sent real mail or looked up live information.",
            "Coordinate work with Agent in the background. Include all relevant context in each delegation.",
            "Use AgentSend for a running agent. Use BackgroundList for previous results. Do not poll.",
            "Call send_to_user to speak. Summarize results when useful.",
          ].join("\n"),
          tools: [speech, askUserQuestionTool], subagents: [researcher, writer],
        })
      }
    };
  }
}
