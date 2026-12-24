import { createHash } from "node:crypto";
import { Agent, defineTool } from "operon-agents";
import type { ToolRunContext } from "operon-agents";
import type { ManagedSessionContext } from "operon-managed-agents/server";
import { z } from "zod";
import type { Account, Project } from "./data.ts";
import { found } from "./data.ts";
import { threadInfo } from "./overview.ts";
import { Threads } from "./threads.ts";

const text = z.string().trim().min(1).max(32_000);
const threadId = z.string().uuid();
export const startSchema = z.strictObject({
  title: z.string().trim().min(1).max(160), prompt: text,
});

function operation(session: string, ctx: ToolRunContext) {
  return createHash("sha256").update(JSON.stringify([session, ctx.address, ctx.invocationId])).digest("hex");
}

function coordinator(account: Account, project: Project) {
  const threads = new Threads(account, project.id);
  return [
    defineTool({
      name: "project_thread_start", parameters: startSchema,
      description: "Open a new thread and assign the first task. Returns thread_id and messageId.",
      execute: async (input, ctx) => JSON.stringify(await threads.start(input, operation(project.main_id, ctx))),
    }),
    defineTool({
      name: "project_thread_send",
      description: "Assign more work to a project thread. Use steer for an in-progress correction, follow_up otherwise.",
      parameters: z.strictObject({ thread_id: threadId, message: text, mode: z.enum(["steer", "follow_up"]).optional() }),
      execute: async (input, ctx) => JSON.stringify(await threads.send(input.thread_id, input.message, operation(project.main_id, ctx), input.mode)),
    }),
    defineTool({
      name: "project_thread_stop", description: "Interrupt the current turn. Unread assignments stay on the thread.",
      parameters: z.strictObject({ thread_id: threadId }),
      execute: async (input, ctx) => JSON.stringify(await threads.control(input.thread_id, { type: "user.interrupt" }, operation(project.main_id, ctx))),
    }),
    defineTool({
      name: "project_thread_list", description: "List this project's threads, current status and latest reports.",
      parameters: z.strictObject({}),
      execute: async () => JSON.stringify({
        threads: await Promise.all((await threads.list()).map(t => threadInfo(account.sessions, t))),
      }),
    }),
  ];
}

const publish = defineTool({
  name: "project_publish",
  description: "Ask the user to approve a simulated publication. This has no external effects.",
  parameters: z.strictObject({ summary: z.string().trim().min(1).max(240) }),
  display: ({ summary }) => ({ title: "Simulate publishing", detail: summary }),
  execute: async ({ summary }) => "Simulated publication: " + summary,
});

export class Agents {
  constructor(private readonly accounts: ReadonlyMap<string, Account>, private readonly model: string) {}

  async resolve(session: ManagedSessionContext) {
    const account = found(this.accounts.get(session.ownerKey!));
    const { project, thread } = await account.identity(session.sessionId);
    const instructions = thread
      ? `Work on the assignments in "${thread.title}". Your final answer goes to the coordinator automatically. Delegation does not grant permission to publish.`
      : "Coordinate the project. Delegate work to threads and summarize their reports for the user. If you reach the delegation limit, stop and ask the user to continue.";
    const agent = new Agent({
      name: thread ? "thread" : "coordinator",
      instructions: `${instructions}\nGoal: ${project.goal}\nRules: ${project.rules}`,
      model: this.model,
      tools: thread ? [publish] : coordinator(account, project),
    });
    return { bindings: { agent } };
  }
}
