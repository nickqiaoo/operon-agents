import { randomUUID } from "node:crypto";
import { createServerHarness } from "operon-agents";
import { defaultCapabilities, PgSessionRepository } from "operon-agents/advanced";
import {
  PgManagedSessionStore, PgSessionWork, SessionService, SessionWorker, StaticEnvironmentRegistry,
} from "operon-managed-agents/server";
import { Agents, withPreview } from "./agents.ts";
import { demoModel } from "./demo.ts";
import type { Gateway } from "./gateway.ts";
import { http } from "./http.ts";

export async function service(gateway: Gateway, userIdsByToken: ReadonlyMap<string, string>) {
  const pool = gateway.vault.pool;
  const metadataStore = new PgManagedSessionStore({ pool });
  const work = new PgSessionWork({ pool, ownerId: randomUUID() });
  const sessions = new SessionService({ metadataStore, work });
  const { modelManager, model } = demoModel();
  const agents = new Agents(gateway, model);
  const servers = ["mcp__mail_work__", "mcp__mail_personal__"];
  const harness = await createServerHarness({
    modelManager,
    sessionCapabilities: ctx => [
      ...defaultCapabilities(ctx).filter(c => c.name === "mcp" || c.name === "compaction"),
      { name: "mail-preview", toolFilters: [tools => tools.map(withPreview)] },
    ],
    infrastructure: () => ({ sessionRepository: new PgSessionRepository(pool) }),
    config: {
      defaults: {
        model, subagents: false,
        permission: {
          mode: "manual",
          rules: servers.flatMap(prefix => ["search_mail", "read_mail"].map(tool => ({
            pattern: prefix + tool, scope: "project" as const, decision: "allow" as const,
          }))),
        },
      },
      policy: { permission: { rules: servers.map(prefix => ({
        pattern: prefix + "send_mail", scope: "project", decision: "ask",
      })) } },
    },
  });
  const worker = new SessionWorker({
    harness, work, metadataStore, deployment: "single-process",
    agents: { resolve: (_, context) => agents.resolve(context) },
    environments: new StaticEnvironmentRegistry({ mail: { workDir: "/" } }),
    claimIntervalMs: 100, inputPollIntervalMs: 100,
    onError: (_error, id) => console.error("Mail worker error", id),
  });
  const app = await http(gateway, sessions, userIdsByToken);
  await worker.start();
  return {
    app, sessions,
    async close() {
      await worker.stop();
      await pool.end?.();
    },
  };
}
