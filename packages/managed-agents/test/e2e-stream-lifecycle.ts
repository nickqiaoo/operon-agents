import assert from "node:assert/strict";
import { get } from "node:http";
import test from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { ManagedAgentsClient } from "../src/client/index.ts";
import {
  createManagedHttpServer, MemoryEventBroadcaster, MemoryManagedSessionStore, MemorySessionWork, SessionService,
} from "../src/server/index.ts";

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

async function fixture(pause?: "auth" | "lookup") {
  const entered = gate(), resume = gate(), closed = gate();
  const broadcaster = new MemoryEventBroadcaster();
  const subscribe = broadcaster.subscribe.bind(broadcaster);
  let live = 0;
  broadcaster.subscribe = (id, callback) => {
    const remove = subscribe(id, callback);
    live++;
    return () => { live--; remove(); };
  };
  const metadataStore = new MemoryManagedSessionStore();
  const service = new SessionService({ work: new MemorySessionWork(), metadataStore, broadcaster });
  const { id } = await service.asUser("alice").create({ agent: "main", environment_id: "default" });
  const lookup = metadataStore.get.bind(metadataStore);
  metadataStore.get = async (...args) => {
    if (pause === "lookup") { entered.release(); await resume.wait; }
    return lookup(...args);
  };
  const http = createManagedHttpServer({ service, heartbeatMs: 10, authorize: async () => {
    if (pause === "auth") { entered.release(); await resume.wait; }
    return { userId: "alice" };
  } });
  http.server.on("request", (req, res) => {
    if (req.url?.endsWith("/stream")) res.once("close", closed.release);
  });
  await http.listen(0, "127.0.0.1");
  const address = http.server.address();
  assert(address && typeof address === "object");
  const baseUrl = "http://127.0.0.1:" + address.port + "/v1";
  return { http, id, entered, resume, closed, live: () => live, broadcaster, baseUrl };
}

const deadline = () => delay(1500, "timeout", { ref: false });

test("return interrupts a pending read even if custom fetch ignores the request signal", async () => {
  let cancelled = 0;
  const body = new ReadableStream<Uint8Array>({ cancel() { cancelled++; } });
  const client = new ManagedAgentsClient({
    baseUrl: "https://example.invalid",
    fetch: async () => new Response(body),
  });
  const stream = await client.sessions.events.stream("demo", { reconnect: false });
  const iterator = stream[Symbol.asyncIterator]();
  const reading = iterator.next();
  assert(body.locked);
  const result = await Promise.race([Promise.all([reading, iterator.return!()]), deadline()]);
  assert(typeof result !== "string" && result.every(item => item.done));
  assert.equal(cancelled, 1);
  assert.equal(body.locked, false);
});

for (const pause of ["auth", "lookup"] as const) {
  for (const stop of ["disconnect", "shutdown"]) {
    test(stop + " during " + pause + " cannot leave an open stream", async () => {
      const f = await fixture(pause);
      const request = get(f.baseUrl + "/sessions/" + f.id + "/events/stream", response => response.resume());
      request.on("error", () => {});
      try {
        await f.entered.wait;
        if (stop === "disconnect") {
          request.destroy();
          await f.closed.wait;
        }
        const closing = stop === "shutdown" ? f.http.close() : undefined;
        f.resume.release();
        await setImmediate();
        if (closing) assert.equal(await Promise.race([closing, deadline()]), undefined);
        assert.equal(f.live(), 0);
      } finally {
        f.resume.release();
        request.destroy();
        await f.http.close();
      }
    });
  }
}

for (const state of ["unread", "reading", "delivered", "reconnecting"]) {
  test("iterator return closes the stream while " + state, async () => {
    const f = await fixture();
    const client = new ManagedAgentsClient({ baseUrl: f.baseUrl });
    const fallback = new AbortController();
    try {
      const stream = await client.sessions.events.stream(f.id, { signal: fallback.signal });
      const iterator = stream[Symbol.asyncIterator]();
      assert.equal(f.live(), 1);
      if (state === "delivered") {
        f.broadcaster.publish(f.id, { type: "session.status_running", id: "evt", processed_at: null });
        assert.equal((await iterator.next()).value.id, "evt");
      }
      const pending = state === "reading" || state === "reconnecting" ? iterator.next() : undefined;
      if (state === "reconnecting") {
        f.http.server.closeAllConnections();
        await f.closed.wait;
        await setImmediate();
      }
      const done = Promise.all([iterator.return!(), pending, f.closed.wait]);
      const results = await Promise.race([done, deadline()]);
      assert(typeof results !== "string", "return() must release the connection, including a pending read");
      assert.equal(results[0].done, true);
      if (pending) assert.equal(results[1]?.done, true);
      assert.equal((await iterator.next()).done, true);
      assert.equal(f.live(), 0);
    } finally { fallback.abort(); await f.http.close(); }
  });
}
