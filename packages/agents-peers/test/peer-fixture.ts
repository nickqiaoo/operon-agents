import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { PGlite } from "@electric-sql/pglite";
import { Agent, createHarness, createServerHarness } from "operon-agents";
import type { Harness } from "operon-agents";
import { MemorySessionRepository, PgSessionRepository } from "operon-agents/advanced";
import type { PgClient, PgPool } from "operon-agents/advanced";
import {
  managedSessionsDDL, PgManagedSessionStore, PgSessionWork, SessionService, SessionWorker, sessionWorkTableDDL,
} from "operon-managed-agents/server";
import { fauxAssistantMessage, fauxToolCall, offeredTools, registerFauxProvider } from "../../agents/test/faux.ts";
import type { Context, FauxResponseStep } from "../../agents/test/faux.ts";
import { fileStore, localRuntime, peers, PEERS_SERVICE } from "../src/index.ts";
import type { PeerNetworkHandle, PeerOptions, PeerCall } from "../src/index.ts";
import { managedRuntime, peersDDL, pgStore } from "../src/managed/index.ts";

export const say = (text: string) => fauxAssistantMessage(text, { stopReason: "stop" });
export const tool = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage(fauxToolCall(name, args, { id: "provider-reuses-id" }), { stopReason: "toolUse" });
export const call = (sessionId: string, invocationId = crypto.randomUUID() as string): PeerCall =>
  ({ sessionId, address: "main", turnId: invocationId, invocationId });

async function database(): Promise<PgPool> {
  const schema = [peersDDL(), sessionWorkTableDDL(), managedSessionsDDL()].join("\n");
  const connectionString = process.env.MANAGED_PG_URL;
  if (connectionString) {
    const driver = "pg";
    const { Pool } = await import(driver);
    const namespace = "peer_test_" + crypto.randomUUID().replaceAll("-", "");
    const pool = new Pool({ connectionString, options: "-c search_path=" + namespace }) as PgPool;
    await pool.query("CREATE SCHEMA " + namespace);
    await pool.query(schema);
    const end = pool.end!.bind(pool);
    pool.end = async () => { await pool.query("DROP SCHEMA " + namespace + " CASCADE"); await end(); };
    return pool;
  }
  const db = new PGlite();
  await db.exec(schema);
  let available = Promise.resolve();
  const connect = async (): Promise<PgClient> => {
    const next = Promise.withResolvers<void>();
    const ready = available;
    available = next.promise;
    await ready;
    return {
      query: async (sql, params) => db.query<Record<string, unknown>>(sql, params && [...params]),
      release: next.resolve,
    };
  };
  return {
    connect,
    async query(sql, params) {
      const client = await connect();
      try { return await client.query(sql, params); }
      finally { client.release(); }
    },
    end: () => db.close(),
  };
}

export async function fixture(managed: boolean, options: Pick<PeerOptions, "limits" | "budget"> = {}) {
  const pool = managed ? await database() : undefined;
  const repository = pool ? new PgSessionRepository(pool) : new MemorySessionRepository();
  const metadataStore = pool && new PgManagedSessionStore({ pool });
  const work = pool && new PgSessionWork({ pool, ownerId: crypto.randomUUID() });
  const service = metadataStore && work && new SessionService({ metadataStore, work });
  const sessions = service?.asUser("alice");
  const dir = await mkdtemp(join(tmpdir(), "peers-contract-"));
  const faux = registerFauxProvider();
  const calls: Context[] = [];
  const steps: FauxResponseStep[] = [];
  faux.setResponses(Array.from({ length: 300 }, (): FauxResponseStep => (ctx, opts, ...rest) => {
    calls.push(ctx);
    const step = steps.shift();
    return typeof step === "function" ? step(ctx, opts, ...rest) : step ?? say("private answer");
  }));
  const broken = () => { throw new Error("creation failed"); };
  const manual = new Set<string>();
  const errors: unknown[] = [];
  let harness: Harness;
  const workers: SessionWorker[] = [];
  let net: PeerNetworkHandle;
  let store: ReturnType<typeof fileStore>;
  const boot = async () => {
    const model = faux.harnessModel();
    const config = { defaults: { ...model.config.defaults, permission: { mode: "yolo" as const } } };
    const infrastructure = () => ({ sessionRepository: repository });
    if (service && pool && work && metadataStore) {
      const runtime = managedRuntime(service);
      const dbStore = pgStore(pool);
      store = dbStore.asUser("alice");
      harness = await createServerHarness({
        ...model, config, infrastructure,
        extensions: [peers({ ...options, runtime, store: dbStore, teammates: { broken, developer: { agent: "default", environment_id: "default" } } })],
      });
      const worker = new SessionWorker({
        harness, metadataStore, work: new PgSessionWork({ pool, ownerId: crypto.randomUUID() }),
        environments: { resolve: () => ({ workDir: "/" }) },
        agents: { resolve: (agent, ctx) => ({
          config: { permission: { mode: manual.has(ctx.sessionId) ? "manual" : "yolo" } },
          bindings: agent.id === "delegator" ? { agent: new Agent({
            name: "main", model: config.defaults.model, subagents: [new Agent({ name: "reviewer" })],
          }) } : {},
        }) },
        concurrency: 1, inputPollIntervalMs: 10, claimIntervalMs: 20, onError: e => errors.push(e),
      });
      net = harness.services.handle<PeerNetworkHandle>(PEERS_SERVICE).asUser("alice");
      await worker.start();
      workers.push(worker);
    } else {
      store = fileStore(dir);
      harness = createHarness({
        ...model, config, infrastructure,
        extensions: [peers({ ...options, runtime: localRuntime(), store, teammates: { broken, developer: {} } })],
      });
      net = harness.services.handle<PeerNetworkHandle>(PEERS_SERVICE);
    }
  };
  await boot();
  async function until(check: () => Promise<boolean> | boolean, label: string) {
    for (let i = 0; i < 500; i++) {
      if (errors.length) throw errors[0];
      if (await check()) return;
      await delay(10);
    }
    assert.fail(`${label} timed out at model call ${calls.length}`);
  }
  const idle = (id: string) => until(async () => {
    if (sessions) return (await sessions.retrieve(id)).status === "idle" && !await work!.peek(id);
    const status = harness.sessions.get(id)?.status;
    return !status || (status.state !== "running" && !status.hasQueuedMessages);
  }, "idle " + id);
  const user = async (id: string, text: string) => {
    if (sessions) await sessions.sendEvents(id, { events: [{ type: "user.message", content: [{ type: "text", text }] }] });
    else await (await harness.sessions.resume(id)).prompt(text);
  };
  const history = async (id: string) => (await harness.sessions.messages(id, { limit: 200 })).items;
  const inputs = async (id: string) => (await history(id)).flatMap(item =>
    item.kind === "message" && item.origin?.kind === "external" ? [item.origin] : []);
  const close = async () => {
    if (workers.length) await Promise.all(workers.splice(0).map(worker => worker.stop()));
    else await harness.close();
  };
  return {
    get harness() { return harness; }, get net() { return net; }, get store() { return store; },
    calls, steps, idle, until, user, inputs, history, sessions, work, service,
    async anotherWorker() {
      assert(sessions);
      const first = { harness, net };
      await boot();
      return first;
    },
    async restart() { await close(); await boot(); await net.reconcile(); },
    async delegator() {
      if (sessions) return (await sessions.create({ agent: "delegator", environment_id: "default" })).id;
      return (await harness.sessions.create({
        bindings: { agent: new Agent({
          name: "main", model: faux.harnessModel().config.defaults.model, subagents: [new Agent({ name: "reviewer" })],
        }) },
      })).id;
    },
    async create(needsApproval = false) {
      const id = sessions ? (await sessions.create({ agent: "default", environment_id: "default", metadata: { member: "forged" } })).id
        : (await harness.sessions.create({ config: { permission: { mode: needsApproval ? "manual" : "yolo" } } })).id;
      if (needsApproval) manual.add(id);
      return id;
    },
    async stop(id: string) {
      if (sessions) await sessions.sendEvents(id, { events: [{ type: "user.interrupt" }] });
      else harness.sessions.get(id)!.cancel();
    },
    async approve(id: string) {
      if (sessions) {
        const events = await sessions.listEvents(id);
        const pending = events.data.findLast(e => e.type === "agent.tool_use");
        assert(pending);
        await sessions.sendEvents(id, { events: [{ type: "user.tool_confirmation", tool_use_id: pending.id, result: "allow" }] });
      } else {
        const session = harness.sessions.get(id)!;
        const pending = await session.core.currentInterruption();
        assert(pending);
        await session.respond({ "provider-reuses-id": { decision: "approved" } });
      }
    },
    tools(ctx: Context) {
      const tools = offeredTools(ctx);
      if (managed) assert(!JSON.stringify(tools.filter(t => ["Team", "Hub"].includes(t.name))).includes("inbox"));
      return tools.map(t => t.name);
    },
    async [Symbol.asyncDispose]() {
      await close();
      await pool?.end?.();
      faux.unregister();
      await rm(dir, { recursive: true, force: true });
      assert.deepEqual(errors, []);
    },
  };
}
