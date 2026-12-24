import { randomUUID } from "node:crypto";
import { createServerHarness } from "operon-agents";
import { defaultCapabilities, PgSessionRepository } from "operon-agents/advanced";
import type { PgPool } from "operon-agents/advanced";
import {
  MemoryEventBroadcaster, PgManagedSessionStore, PgSessionWork, SessionService, SessionWorker, StaticEnvironmentRegistry,
} from "operon-managed-agents/server";
import { Agents } from "./agents.ts";
import { Bots } from "./bots.ts";
import { demoModel } from "./demo.ts";
import { http } from "./http.ts";

export async function service(pool: PgPool, userIdsByToken: ReadonlyMap<string, string>, runtime = demoModel()) {
  const broadcaster = new MemoryEventBroadcaster();
  const metadataStore = new PgManagedSessionStore({ pool });
  const work = new PgSessionWork({ pool, ownerId: randomUUID() });
  const sessions = new SessionService({ metadataStore, work, broadcaster });
  const bots = new Bots(pool, sessions);
  const agents = new Agents(bots, runtime.model);
  const allowed = ["send_to_user", "flight_lookup", "Agent", "AgentSend", "BackgroundList", "BackgroundStop", "AskUserQuestion"];
  const harness = await createServerHarness({
    modelManager: runtime.modelManager,
    sessionCapabilities: ctx => defaultCapabilities(ctx).filter(c => c.name === "background" || c.name === "compaction"),
    infrastructure: () => ({ sessionRepository: new PgSessionRepository(pool) }),
    config: {
      defaults: {
        model: runtime.model, subagents: false,
        permission: { mode: "manual", rules: allowed.map(pattern => ({ pattern, scope: "project", decision: "allow" })) },
      },
      policy: { permission: { rules: [{ pattern: "send_mail", scope: "project", decision: "ask" }] } },
    },
  });
  const worker = new SessionWorker({
    harness, work, metadataStore, broadcaster, deployment: "single-process",
    agents: { resolve: (_, context) => agents.resolve(context) },
    environments: new StaticEnvironmentRegistry({ assistant: { workDir: "/" } }),
    claimIntervalMs: 100, inputPollIntervalMs: 100,
    onError: (error, id) => console.error("Worker error", id, error instanceof Error ? error.name : "Error"),
  });
  const app = await http(bots, broadcaster, userIdsByToken);
  await worker.start();
  return {
    app, bots, harness,
    async close() {
      await worker.stop();
      await pool.end?.();
    },
  };
}
