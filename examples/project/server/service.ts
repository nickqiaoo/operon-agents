import { randomUUID } from "node:crypto";
import { createServerHarness } from "operon-agents";
import { defaultCapabilities, PgSessionRepository } from "operon-agents/advanced";
import type { PgPool } from "operon-agents/advanced";
import {
  MemoryEventBroadcaster, PgManagedSessionStore, PgSessionWork,
  SessionService, SessionWorker, StaticEnvironmentRegistry,
} from "operon-managed-agents/server";
import { z } from "zod";
import { Account } from "./data.ts";
import { Agents } from "./agents.ts";
import { demoModel } from "./demo.ts";
import { recover } from "./maintenance.ts";
import { http } from "./http.ts";

export const usersSchema = z.array(z.strictObject({
  userId: z.string().trim().min(1), token: z.string().trim().min(1),
})).min(1);

const allowed = [
  "project_thread_start", "project_thread_list", "project_thread_send", "project_thread_stop",
];

export async function service(pool: PgPool, users: z.infer<typeof usersSchema>,
  model: string | ReturnType<typeof demoModel> = demoModel()) {
  const broadcaster = new MemoryEventBroadcaster();
  const metadataStore = new PgManagedSessionStore({ pool });
  const work = new PgSessionWork({ pool, ownerId: randomUUID() });
  const sessions = new SessionService({ work, metadataStore, broadcaster });
  const byToken = new Map<string, Account>();
  const byUserId = new Map<string, Account>();
  for (const { token, userId } of users) {
    if (byToken.has(token) || byUserId.has(userId)) throw new Error("Use unique project accounts and tokens");
    const account = new Account(userId, pool, sessions);
    byToken.set(token, account);
    byUserId.set(userId, account);
  }
  const demo = typeof model !== "string";
  const agents = new Agents(byUserId, demo ? model.model : model);
  const harness = await createServerHarness({
    modelManager: demo ? model.modelManager : undefined,
    sessionCapabilities: ctx => defaultCapabilities(ctx).filter(c => c.name === "compaction"),
    infrastructure: () => ({ sessionRepository: new PgSessionRepository(pool) }),
    config: {
      defaults: {
        subagents: false,
        permission: { mode: "manual", rules: allowed.map(pattern => ({ pattern, decision: "allow", scope: "project" })) },
      },
      policy: { permission: { rules: [{ pattern: "project_publish", scope: "project", decision: "ask" }] } },
    },
  });
  const worker = new SessionWorker({
    harness, metadataStore, work, broadcaster,
    agents: { resolve: (_, session) => agents.resolve(session) },
    environments: new StaticEnvironmentRegistry({ project: { workDir: "/" } }),
    deployment: "single-process", inputPollIntervalMs: 100, claimIntervalMs: 100,
    onError: (error, sessionId) => console.error("Worker error", sessionId, error instanceof Error ? error.name : "unknown"),
  });
  const app = await http(byToken, broadcaster, demo);
  for (const account of byUserId.values()) await recover(account);
  await worker.start();
  return { app, byUserId, close: () => worker.stop() };
}
