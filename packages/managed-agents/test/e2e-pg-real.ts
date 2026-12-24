/** Shared SQL contract. Set MANAGED_PG_URL and/or MANAGED_MYSQL_URL to run the
 * corresponding integration suite on a disposable database. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, createHarness, createServerHarness, LocalEnvironment } from "operon-agents";
import { askUserQuestionTool, DiskSessionRepository, PgSessionRepository } from "operon-agents/advanced";
import type { PgExecutor } from "operon-agents/advanced";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "./faux.ts";
import { managedSessionsDDL, PgManagedSessionStore } from "../src/server/metadata-pg.ts";
import { SessionService } from "../src/server/session-service.ts";
import { checkInputContract } from "./input-contract.ts";
import { checkRepairContract } from "./repair-contract.ts";
import { SessionWorker } from "../src/server/session-worker.ts";
import { PgSessionWork, sessionWorkTableDDL } from "../src/server/work-pg.ts";
import type { SessionWork } from "../src/server/work.ts";
import type { InboxEntry } from "../src/server/inbox.ts";

import { createPool } from "mysql2/promise";
import type { MysqlPool } from "../src/server/sql.ts";
import { MysqlSessionWork, mysqlSessionWorkDDL, MysqlManagedSessionStore, mysqlManagedSessionsDDL } from "../src/server/index.ts";

const pgUrl = process.env["MANAGED_PG_URL"];
const mysqlUrl = process.env["MANAGED_MYSQL_URL"];
if (!pgUrl && !mysqlUrl) console.log("Skipping real SQL tests (MANAGED_PG_URL, MANAGED_MYSQL_URL)");
if (pgUrl) await suite(pgUrl, false);
if (mysqlUrl) await suite(mysqlUrl, true);

async function suite(url: string, mysql: boolean) {
  const checks: Array<[string, boolean]> = [];
  function check(label: string, ok: boolean): void {
    checks.push([label, ok]);
    console.log(ok ? `✅ ${label}` : `❌ ${label}`);
  }

  const pgModule = "pg";
  const { default: pg } = await import(pgModule) as { default: { Pool: new (options: { connectionString: string }) => PgExecutor & { end(): Promise<void> } } };
  const pgPool = mysql ? undefined : new pg.Pool({ connectionString: url });
  const myPool = mysql ? createPool(url) : undefined;
  const pool = myPool ?? pgPool!;
  const table = `work_${String(Date.now())}`;
  const metadataTable = `meta_${String(Date.now())}`;

  const workerStore = (ownerId: string, ttlMs?: number) => myPool
    ? new MysqlSessionWork({ pool: myPool, ownerId, table, ttlMs })
    : new PgSessionWork({ pool: pgPool!, ownerId, table, ttlMs });
  const sessionStore = () => myPool
    ? new MysqlManagedSessionStore({ pool: myPool, table: metadataTable })
    : new PgManagedSessionStore({ pool: pgPool!, table: metadataTable });

  const message = (text: string, at = Date.now()): InboxEntry => ({
    event: { type: "user.message", content: [{ type: "text", text }], id: `sevt_${crypto.randomUUID()}`, processed_at: null },
    acceptedAt: at,
  });

  async function workTable(): Promise<void> {
    const alpha = workerStore("alpha", 1000);
    const beta = workerStore("beta", 1000);
    check("claim: an empty table offers nothing", (await alpha.claim()) === undefined);

    const [one, two] = [message("one"), message("two")];
    await alpha.append("s1", [one!, two!]);
    let duplicate = false;
    try { await alpha.append("s1", [message("rollback"), two!]); } catch { duplicate = true; }
    const pending = await alpha.pending("s1");
    check("append: rejected batch rolls back in full", duplicate && pending.length === 2);
    check("append: inputs are pending in the order sent", pending.map((e) => e.event.id).join() === [one!.event.id, two!.event.id].join());
    check("append: acceptedAt round-trips", Math.abs(pending[0]!.acceptedAt - one!.acceptedAt) < 2);
    check("append: content round-trips", pending[0]!.event.type === "user.message" && pending[0]!.event.content[0]!.text === "one");

    const [head] = await alpha.pending("s1", { limit: 1 });
    const tail = await alpha.pending("s1", { limit: 1, after: head!.sequence });
    check("pending: keyset pages", head?.event.id === one!.event.id && tail.length === 1 && tail[0]?.event.id === two!.event.id);
    const lease = (await alpha.claim())!;
    check("claim: a woken session is offered", lease?.sessionId === "s1");
    check("claim: a held session is not offered again", (await beta.claim()) === undefined);

    let refused = false;
    try { await beta.settleInputs("s1", [one!.event.id], "consumed", lease.fence); } catch { refused = true; }
    check("acknowledge: another owner at the same fence is refused", refused);
    await alpha.settleInputs("s1", [one!.event.id], "consumed", lease.fence);
    check("acknowledge: the holder marks processed", (await alpha.pending("s1")).map((e) => e.event.id).join() === two!.event.id);
    const consumed = await alpha.processedInput("s1", one!.event.id);
    check("result: the cursor starts at consumption, after other queued inputs",
      consumed !== undefined && consumed.after === tail[0]!.sequence && consumed.event.id === one!.event.id &&
      !await alpha.processedInput("s1", two!.event.id) && !await alpha.processedInput("s2", one!.event.id));

    await alpha.recordOutput("s1", [
      { type: "session.status_running", id: "out_1", processed_at: null },
      { type: "agent.message", id: "out_2", processed_at: null, content: [{ type: "text", text: "hi" }] },
    ], lease.fence, "17");
    await alpha.recordOutput("s1", [{ type: "session.status_running", id: "out_1", processed_at: null }], lease.fence);
    await alpha.settleInputs("s1", [one!.event.id], "consumed", lease.fence);
    const repeated = await beta.processedInput("s1", one!.event.id);
    check("result: a lost receipt cannot advance the boundary past the answer", repeated?.after === consumed?.after &&
      (await beta.listEvents("s1", { page: repeated?.after, limit: 10 })).data.map(e => e.id).join() === "out_1,out_2");
    check("batch: active work", (await alpha.statuses(["s1"])).get("s1") === "running");
    const all = await alpha.listEvents("s1", { limit: 100 });
    check("history: inputs and outputs interleaved, a repeated id skipped", all.data.map((e) => e.id).join() === [one!.event.id, two!.event.id, "out_1", "out_2"].join());
    check("history: processed inputs carry processed_at", all.data[0]!.processed_at !== null && all.data[1]!.processed_at === null);
    check("history: outputs are stamped processed", all.data[2]!.processed_at !== null);
    check("latestStatus: the newest session.status_* event", (await alpha.latestStatus("s1"))?.id === "out_1");
    const page1 = await alpha.listEvents("s1", { limit: 3, order: "desc" });
    const page2 = await alpha.listEvents("s1", { limit: 3, order: "desc", page: page1.next! });
    check("history: pages descending", page1.data.map((e) => e.id).join() === ["out_2", "out_1", two!.event.id].join() && page2.data.map((e) => e.id).join() === one!.event.id && page2.next === undefined);

    await alpha.recordOutput("s1", [{ type: "session.status_idle", id: "paused", processed_at: null,
      stop_reason: { type: "requires_action", event_ids: ["confirm"] } }], lease.fence);
    await alpha.recordOutput("s1", [{ type: "session.status_running", id: "out_1", processed_at: null }], lease.fence);
    check("batch: dedup replay cannot undo a pause", (await alpha.statuses(["s1"])).get("s1") === "idle");
    await beta.append("s1", [{ event: { type: "user.interrupt", id: "interrupt", processed_at: null }, acceptedAt: Date.now() }]);
    check("batch: control input wakes a pause", (await alpha.statuses(["s1"])).get("s1") === "running");

    const controls = await alpha.pending("s1", { kind: "control", limit: 5 });
    check("pending: controls pass ordinary messages", controls.length === 1 && controls[0]?.event.id === "interrupt");
    check("pending: last interrupt", (await alpha.pending("s1", { kind: "interrupt", limit: 1 }))[0]?.event.id === "interrupt");

    // clearWake: an append after it re-wakes; release keeps the wake for the next claim.
    await lease.clearWake();
    await beta.append("s1", [message("three")]);
    await lease.release();
    const next = await beta.claim();
    check("projection: a live commit advances the cursor atomically", next?.cursor === "17");
    check("clearWake/release: an event sent after the last look is claimed next", next?.sessionId === "s1");

    // Takeover after the TTL; the old holder's writes are fenced out.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await beta.wake("fresh");
    const takeover = await alpha.claim();
    check("projection: abandoned leases resume from the last output", takeover?.abandoned === true && takeover.cursor === "17");
    check("claim: a lapsed lease is taken over", takeover?.sessionId === "s1" && takeover.fence > next!.fence);
    const fresh = await beta.claim();
    check("claim: expired work precedes a fresh wake without losing either", fresh?.sessionId === "fresh");
    await fresh!.release();
    check("renew: the superseded holder learns it lost", (await next!.renew()) === false && next!.signal.aborted);
    refused = false;
    try { await beta.recordOutput("s1", [{ type: "session.status_idle", id: "late", processed_at: null, stop_reason: { type: "end_turn" } }], next!.fence); } catch { refused = true; }
    check("recordOutput: the superseded holder is fenced out", refused);
    check("renew: the current holder renews", await takeover!.renew());
    await takeover!.reschedule("failure");
    check("reschedule: frees the lease without a hot loop", !await alpha.peek("s1") && !await beta.claim());
    check("reschedule: public state reflects backoff", (await beta.statuses(["s1"])).get("s1") === "rescheduling");
    await new Promise(resolve => setTimeout(resolve, 1_200));
    const retry = await beta.claim();
    check("reschedule: another worker takes the pending work", retry?.sessionId === "s1" && retry.retry === true);
    check("failures: the lapsed lease and the failed hold both count", takeover!.failures === 1 && retry!.failures === 2);
    await retry!.reschedule("handoff");
    const handed = await alpha.claim();
    check("handoff: offered at once, still unfinished, not a failure",
      handed?.sessionId === "s1" && handed.retry === true && handed.failures === 2);
    await handed!.settleOutput();
    await handed!.reschedule("handoff");
    const progressed = await beta.claim();
    check("failures: a finished turn starts the count over", progressed?.sessionId === "s1" && progressed.failures === 0);
    await progressed!.release();

    await Promise.all([alpha.wake("q1"), alpha.wake("q2")]);
    const claims = await Promise.all([alpha.claim(), beta.claim()]);
    check("claim: workers take different rows", claims.every(Boolean) && claims[0]!.sessionId !== claims[1]!.sessionId);
    for (const claim of claims) await claim?.release();
    const leases = await Promise.all([alpha.acquire("s1"), beta.acquire("s1")]);
    check("acquire: one winner", leases.filter(Boolean).length === 1);
    await leases.find(Boolean)!.release();
    const parked = await alpha.acquire("parked");
    await parked!.release("waiting_child");
    check("waiting child: released parent is running", (await beta.statuses(["parked"])).get("parked") === "running");
    const settling = await alpha.acquire("parked");
    await settling!.release("waiting_input");
    check("waiting input: parked session is idle", (await beta.statuses(["parked"])).get("parked") === "idle");
    const sealed = await alpha.acquire("parked");
    await sealed!.terminate();
    let conflict = false;
    try { await beta.append("parked", [message("race")]); } catch (error) { conflict = (error as Error).name === "ManagedConflictError"; }
    check("archive wins: no input was accepted after sealing", conflict && !(await beta.pending("parked")).length);
    await sealed!.release();
    check("archive: terminal across release", (await beta.statuses(["parked"])).get("parked") === "terminated");
    const accepting = await alpha.acquire("accepting");
    await beta.append("accepting", [message("first")]);
    let refusedArchive = false;
    try { await accepting!.terminate(); } catch { refusedArchive = true; }
    check("input wins: archive rejected under lease", refusedArchive && (await alpha.pending("accepting")).length === 1);
    await accepting!.release();
    await alpha.purge("accepting");
    await alpha.purge("parked");
    let rejected = false;
    try { await beta.append("parked", [message("late")], "existing"); }
    catch (error) { rejected = (error as Error).name === "ManagedConflictError"; }
    check("purge: a delayed request cannot recreate a deleted queue", rejected &&
      (await alpha.statuses(["parked"])).size === 0 && !(await alpha.pending("parked")).length);
    await alpha.purge("s1");
    check("purge: history and row are gone", (await alpha.listEvents("s1", { limit: 10 })).data.length === 0 && !(await alpha.peek("s1")));
  }

  async function metadataStore(): Promise<void> {
    const store = sessionStore();
    const doc = { sessionId: "m1", agent: { id: "default" }, environment: { id: "env" }, createdAt: 1, updatedAt: 1 };
    check("metadata: create claims the id", (await store.create(doc)) === true);
    check("metadata: a second claim fails", (await store.create(doc)) === false);
    await store.update("m1", { title: "renamed" });
    check("metadata: update round-trips", (await store.get("m1"))?.title === "renamed");
    check("metadata: list", (await store.list({ limit: 5, order: "desc" })).data.some((m) => m.sessionId === "m1"));
    const scope = { userId: "Acme" };
    await store.update("m1", { title: "hidden" }, scope);
    check("scope: a NULL user_id grants no read or write access", !(await store.get("m1", scope))
      && !(await store.list({ ...scope, limit: 5, order: "desc" })).data.some(m => m.sessionId === "m1")
      && (await store.get("m1"))?.title === "renamed");
    await store.markDeleted("m1");
    await store.purge("m1");
    const api = new SessionService({ metadataStore: store, work: workerStore("api") });
    const tenant = api.asUser("Acme");
    const foreign = api.asUser("acme");
    for (const id of ["x", "y", "z"]) await store.create({ ...doc, sessionId: id, userId: "Acme", agent: {id: "a", version: "4"} });
    await foreign.create({ agent: "agent", environment_id: "env" });
    const first = await tenant.list({ limit: 1 });
    await tenant.delete("z");
    await tenant.delete("z");
    check("delete: retained, hidden and user scoped", !(await store.get("z")) &&
      (await store.get("z", { userId: "Acme", includeDeleted: true }))?.deletedAt !== undefined &&
      !(await store.get("z", { userId: "acme", includeDeleted: true })));
    const second = await tenant.list({ page: first.next_page!, limit: 1 });
    check("page: tied timestamps, deleted cursor", first.data[0]?.id === "z" && second.data[0]?.id === "y");
    check("scope: case sensitive user ID", (await foreign.list()).data.length === 1);
    await store.update("x", {title:"foreign"}, {userId:"acme"});
    check("scope: no foreign writes", (await store.get("x"))?.title === undefined);
    await Promise.all([tenant.update("x", { title: "hello" }), tenant.update("x", { metadata: { n: 3 } })]);
    const x = await tenant.retrieve("x");
    check("patch: concurrent changes survive", x.metadata["n"] === 3 && x.title === "hello" && x.agent.version === "4");
    const asc = await tenant.list({ order: "asc", limit: 1 });
    check("page: ascending", (await tenant.list({ order: "asc", page: asc.next_page! })).data[0]?.id === "y");
    await workerStore("api").register("x"); // This fixture inserted the metadata directly.
    const delivery = { type: "external.message" as const, source: "ci", event_id: "evt", text: "green" };
    const [a, b] = await Promise.all([tenant.deliverExternal("x", delivery), tenant.deliverExternal("x", delivery)]);
    const [item, ...more] = await workerStore("api").pending("x");
    check("external events: concurrent retries create one pending input", a === b && item?.event.id === a && more.length === 0);
    check("external events: delivery survives SQL encoding", item?.event.type === "external.message" &&
      item.event.event_id === "evt" && item.event.source === "ci" && item.event.text === "green");
    const queue = workerStore("api");
    const lease = (await queue.acquire("x"))!;
    await queue.settleInputs("x", [a], "consumed", lease.fence);
    await lease.release("idle");
    const duplicate = await tenant.deliverExternal("x", delivery);
    check("external events: a late retry leaves a drained session idle", duplicate === a &&
      (await tenant.retrieve("x")).status === "idle" && !(await queue.pending("x")).length);
    await tenant.archive("x");
    check("archive: listed as terminated", (await tenant.retrieve("x")).status === "terminated");
    await queue.purge("z");
    await queue.purge("x");
    check("metadata: delete", (await store.get("m1")) === undefined);
  }

  async function indexedPage() {
    // A late page in a multi-tenant catalog. Inspect the actual SQL the service issues.
    const records = Array.from({ length: 20000 }, (_, i) =>
      `('id_${i}', 'user_${i % 100}', 'agent', 'env', ${i}, ${i})`);
    for (let i = 0; i < records.length; i += 1000) {
      await pool.query(`INSERT INTO ${metadataTable}
        (id, user_id, agent_id, environment_id, created_at, updated_at) VALUES ${records.slice(i, i + 1000).join(",")}`);
    }
    await pool.query((mysql ? "ANALYZE TABLE " : "ANALYZE ") + metadataTable);
    const queries: { sql: string; values: unknown[] }[] = [];
    const pgTrace: PgExecutor = {
      query(sql, values = []) {
        queries.push({ sql, values: [...values] });
        return pgPool!.query(sql, values);
      },
    };
    const mysqlTrace: MysqlPool = {
      getConnection: () => myPool!.getConnection(),
      async query(sql, values = []) {
        queries.push({ sql, values });
        return myPool!.query(sql, values);
      },
    };
    const service = new SessionService({
      userId: "user_41",
      metadataStore: mysql
        ? new MysqlManagedSessionStore({ pool: mysqlTrace, table: metadataTable })
        : new PgManagedSessionStore({ pool: pgTrace, table: metadataTable }),
      work: mysql
        ? new MysqlSessionWork({ pool: mysqlTrace, table, ownerId: "api" })
        : new PgSessionWork({ pool: pgTrace, table, ownerId: "api" }),
    });
    const first = await service.list({ limit: 150 });
    const next = await service.list({ limit: 20, page: first.next_page! });
    check("catalog: 20k rows, scoped deep page", next.data.length === 20 && next.data[0]?.id === "id_4941");
    check("catalog: two queries per page", queries.length === 4);
    const { sql, values } = queries[2]!;
    if (myPool) {
      const [plan] = await myPool.query("EXPLAIN " + sql, values);
      const row = (plan as { key: string; Extra: string }[])[0]!;
      check("catalog: user index without filesort", row.key === "idx_user_list" && !row.Extra?.includes("filesort"));
    } else {
      const plan = (await pgPool!.query("EXPLAIN " + sql, values)).rows.map(r => r["QUERY PLAN"]).join(" ");
      check("catalog: scoped index range scan", plan.includes(metadataTable + "_user_list") && plan.includes("ROW(created_at, id)"));
    }
  }

  async function recovery(): Promise<void> {
    // With both URLs present, exercise independent MySQL work and PostgreSQL
    // transcript commits. A MySQL-only run uses disk on a single worker host.
    const runtime = pgPool ?? (pgUrl && new pg.Pool({ connectionString: pgUrl }));
    const root = mkdtempSync(join(tmpdir(), "worker-transfer-"));
    const faux = registerFauxProvider();
    const api = workerStore("api");
    const service = new SessionService({ work: api, metadataStore: sessionStore() }).asUser("alice");
    const fault = new Error("injected output disconnect");
    const errors: unknown[] = [];
    const questionAgent = new Agent({
      name: "main", model: faux.harnessModel().config.defaults.model, tools: [askUserQuestionTool],
    });
    const worker = async (work: SessionWork) => new SessionWorker({
      work, metadataStore: sessionStore(), environments: { resolve: () => ({ workDir: "/" }) },
      agents: { resolve: ref => ref.id === "questions" ? { bindings: { agent: questionAgent } } : {} },
      deployment: runtime ? "distributed" : "single-process", claimIntervalMs: 20, inputPollIntervalMs: 20,
      harness: await createServerHarness({
        ...faux.harnessModel(), infrastructure: () => ({
          sessionRepository: runtime ? new PgSessionRepository(runtime) : new DiskSessionRepository(root),
        }),
      }),
      onError(error) { if (error !== fault) errors.push(error); },
    });
    async function until(condition: () => Promise<boolean>) {
      for (let i = 0; i < 250; i++) {
        if (await condition()) return;
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      throw new Error("Worker transfer timed out: " + errors.map(String).join(", "));
    }
    try {
      for (const committed of [false, true]) {
        let failures = 0, calls = 0;
        faux.setResponses([async () => { calls++; return fauxAssistantMessage("delivered", { stopReason: "stop" }); }]);
        const firstTable: SessionWork = workerStore("source");
        const save = firstTable.recordOutput.bind(firstTable);
        firstTable.recordOutput = async (...args) => {
          if (args[1].some(e => e.type === "agent.message") && failures < 2) {
            failures++;
            if (committed) await save(...args);
            throw fault;
          }
          await save(...args);
        };
        const first = await worker(firstTable);
        const next = await worker(workerStore("destination"));
        const session = await service.create({ agent: "default", environment_id: "env" });
        const sent = await service.sendEvents(session.id, { events: [
          { type: "user.message", content: [{ type: "text", text: "once" }] },
        ] });
        try {
          await first.start();
          await until(async () => failures === 2 && !await api.peek(session.id));
          await first.stop();
          let blocked = false;
          try { await service.archive(session.id); }
          catch (error) { blocked = (error as Error).name === "ManagedConflictError"; }
          check("transfer: archiving cannot erase recovery state", blocked &&
            (await service.retrieve(session.id)).status === "rescheduling");
          await next.start();
          await until(async () => !await api.peek(session.id) && (await service.retrieve(session.id)).status === "idle");
          const history = (await service.listEvents(session.id)).data;
          const start = history.find(e => e.type === "span.model_request_start");
          const end = history.find(e => e.type === "span.model_request_end");
          check("transfer: one complete response after disconnect " + (committed ? "after commit" : "before commit"),
            !errors.length && calls === 1 && !!start && start.id === end?.model_request_start_id &&
            history.filter(e => e.type === "agent.message").length === 1 &&
            history.filter(e => e.type === "session.status_idle").length === 1 &&
            history.at(-1)?.type === "session.status_idle" && !(await api.pending(session.id)).length);
          const result = await service.listEvents(session.id, { page: sent.result_page });
          check("transfer: the original result cursor follows the handoff", !!sent.result_page &&
            result.data[0]?.id === sent.data[0]?.id && result.data.some(e => e.type === "agent.message" &&
              e.content[0]?.text === "delivered") && result.data.at(-1)?.type === "session.status_idle");
          await service.delete(session.id);
          await until(async () => {
            const repository = runtime ? new PgSessionRepository(runtime) : new DiskSessionRepository(root);
            return !!(await repository.get(session.id))?.deletedAt && !await api.peek(session.id);
          });
          check("delete: runtime hidden and SQL history retained", !(await sessionStore().get(session.id)) &&
            (await sessionStore().get(session.id, { userId: "alice", includeDeleted: true }))?.deletedAt !== undefined &&
            (await api.listEvents(session.id, { limit: 100 })).data.length === history.length && calls === 1);
        } finally { await first.stop(); await next.stop(); }
      }

      const first = await worker(workerStore("questions-a"));
      const next = await worker(workerStore("questions-b"));
      try {
        faux.setResponses([fauxAssistantMessage(["one", "two"].map(question =>
          fauxToolCall("AskUserQuestion", { questions: [{ question, options: [{ label: "A" }, { label: "B" }] }] })),
          { stopReason: "toolUse" }), fauxAssistantMessage("both answered", { stopReason: "stop" })]);
        const { id } = await service.create({ agent: "questions", environment_id: "env" });
        const sent = await service.sendEvents(id, { events: [{ type: "user.message", content: [{ type: "text", text: "ask" }] }] });
        await first.start();
        const idle = async () => !await api.peek(id) && (await service.retrieve(id)).status === "idle";
        await until(idle);
        const questions = (await service.listEvents(id)).data.filter(e => e.type === "agent.custom_tool_use");
        const answer = (index: number, text: string) => ({
          type: "user.custom_tool_result" as const, custom_tool_use_id: questions[index]!.id,
          content: [{ type: "text" as const, text }],
        });
        const lease = (await api.acquire(id))!;
        try {
          for (let i = 0; i < 3; i++) await service.sendEvents(id, { events: Array.from({ length: 50 }, () => answer(0, "old")) });
          await service.sendEvents(id, { events: [answer(0, "latest")] });
        } finally { await lease.release(); }
        await until(idle);
        await first.stop();
        const pending = await api.pending(id);
        const kept = pending[0]?.event;
        check("transfer: one durable reply after three pages", pending.length === 1 &&
          kept?.type === "user.custom_tool_result" && kept.content[0]?.text === "latest");
        await service.sendEvents(id, { events: [answer(1, "second")] });
        await next.start();
        await until(idle);
        const history = (await service.listEvents(id, { page: sent.result_page, limit: 500 })).data;
        const end = history.at(-1);
        check("transfer: the next worker resumes once with both answers", !errors.length &&
          history.filter(e => e.type === "agent.tool_result").length === 2 &&
          history.filter(e => e.type === "agent.message").length === 1 && !(await api.pending(id)).length &&
          end?.type === "session.status_idle" && end.stop_reason.type === "end_turn" && end.stop_reason.outcome === "completed");
      } finally { await first.stop(); await next.stop(); }
    } finally {
      if (runtime && runtime !== pgPool) await runtime.end();
      faux.unregister();
      rmSync(root, { recursive: true, force: true });
    }
  }

  async function fullRun(): Promise<void> {
    const root = mkdtempSync(join(tmpdir(), "pg-real-"));
    const workDir = join(root, "work");
    mkdirSync(workDir, { recursive: true });
    const faux = registerFauxProvider();
    faux.setResponses([fauxAssistantMessage("over postgres", { stopReason: "stop" })]);
    const repository = pgPool ? new PgSessionRepository(pgPool) : new DiskSessionRepository(join(root, "sessions"));
    const metadata = sessionStore();
    const work = workerStore("api");
    const service = new SessionService({ work, metadataStore: metadata });
    const harness = createHarness({
      infrastructure: () => ({ sessionRepository: repository, environment: new LocalEnvironment(workDir) }),
      ...faux.harnessModel(),
      config: { eventPublication: "committed", defaults: { ...faux.harnessModel().config.defaults, permission: { mode: "yolo" } } }
    });
    const worker = new SessionWorker({
      profile: "single-tenant", deployment: pgPool ? "distributed" : "single-process", harness, metadataStore: metadata, environments: { resolve: () => ({ workDir }) },
      work: workerStore("worker"), concurrency: 1, claimIntervalMs: 20, inputPollIntervalMs: 20, onError: error => console.error(error),
    });
    await worker.start();
    try {
      const session = await service.create({ agent: "default", environment_id: "env", initial_events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }] });
      const deadline = Date.now() + 8_000;
      let types: string[] = [];
      while (Date.now() < deadline) {
        types = (await service.listEvents(session.id, { limit: 100 })).data.map((e) => e.type);
        if (types.includes("session.status_idle")) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      check("full run: service + worker over SQL", JSON.stringify(types) === JSON.stringify(["user.message", "session.status_running", "span.model_request_start", "agent.message", "span.model_request_end", "session.status_idle"]));
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("Agent", { name: "helper", subagent_type: "coder", prompt: "check", description: "verify" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("child completed", { stopReason: "stop" }),
        fauxAssistantMessage("parent completed", { stopReason: "stop" }),
      ]);
      await service.sendEvents(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "delegate" }] }] });
      let resumed = false;
      for (let i = 0; i < 150; i++) {
        const events = await service.listEvents(session.id, { limit: 100 });
        resumed = events.data.some(e => e.type === "agent.message" && e.content[0]?.text === "parent completed");
        if (resumed && !await work.peek(session.id)) break;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      const task = await work.tasks.previous(session.id, "helper");
      check("worker: dispatch and resume under one slot", resumed && task?.result?.output === "child completed");
      check("worker: child ids for deletion", (await work.tasks.childIds(session.id))[0] === task?.childId && !!task);
      const page = await service.listTasks(session.id);
      check("worker: indexed subagent history", page.data.length === 1 && page.data[0]?.status === "completed");
      // Do not race the repair loop for the due refresh we inspect below.
      await worker.stop();
      const held = await work.acquire(session.id);
      if (!held) throw new Error("expected free parent");
      await work.refreshes.schedule(session.id, Date.now() - 100, held.fence);
      await held.release();
      check("worker: durable refresh deadline", (await work.refreshes.due()).some(r => r.sessionId === session.id));
      check("worker: task outbox drained", !!task?.sent && !(await work.tasks.outbox()).length);
      const archived = await service.archive(session.id);
      check("archive: removes the durable refresh", archived.status === "terminated" &&
        !(await work.refreshes.due()).some(r => r.sessionId === session.id));
    } finally {
      await worker.stop();
      faux.unregister();
      rmSync(root, { recursive: true, force: true });
    }
  }

  try {
    for (let pass = 0; pass < 2; pass++) {
      if (myPool) {
        for (const ddl of [...mysqlSessionWorkDDL(table), mysqlManagedSessionsDDL(metadataTable)]) await myPool.query(ddl);
      } else {
        await pgPool!.query(sessionWorkTableDDL(table));
        await pgPool!.query(managedSessionsDDL(metadataTable));
      }
    }
    await workTable();
    await metadataStore();
    await indexedPage();
    await fullRun();
    await recovery();
    await checkInputContract(workerStore("contract"), sessionStore(), workerStore("peer"));
    await checkRepairContract(workerStore("repair"), workerStore("peer"));
  } finally {
    for (const name of [table + "_tasks", table + "_events", table, metadataTable]) await pool.query("DROP TABLE IF EXISTS " + name);
    await pool.end();
  }
  const passed = checks.filter(([, ok]) => ok).length;
  console.log(`\n${passed}/${checks.length} checks passed`);
  if (passed !== checks.length) process.exit(1);
  console.log("✅ REAL SQL E2E PASS", mysql ? "mysql" : "postgres");
}
