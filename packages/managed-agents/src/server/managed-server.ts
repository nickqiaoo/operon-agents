import { MemoryEventBroadcaster } from "./broadcast.ts";
import { createManagedHttpServer, type ManagedHttpServer, type ManagedHttpServerOptions } from "./http-server.ts";
import { SessionService, type SessionServiceOptions } from "./session-service.ts";
import { SessionWorker, type SessionWorkerOptions } from "./session-worker.ts";

/**
 * The API and a worker in one process, over one set of stores. Every option means what it means
 * on the part it belongs to: {@link SessionWorkerOptions}, {@link SessionServiceOptions} and
 * {@link ManagedHttpServerOptions}.
 *
 * `broadcaster` defaults to an in-memory one, which reaches subscribers in this process only. With
 * a work table other nodes also claim from, pass a cross-process one (`RedisEventBroadcaster`).
 */
export interface ManagedServerOptions<TContext = unknown> extends
  SessionWorkerOptions<TContext>,
  Pick<SessionServiceOptions, "ownerKey" | "validateCreate">,
  Omit<ManagedHttpServerOptions, "service"> {}

export interface ManagedServer<TContext = unknown> {
  readonly service: SessionService;
  readonly worker: SessionWorker<TContext>;
  readonly http: ManagedHttpServer;
  /** Check the deployment, start claiming work, then accept requests. */
  listen(port: number, hostname?: string): Promise<void>;
  /** Stop accepting requests, then stop the worker, which ends its runs and closes the harness. */
  close(): Promise<void>;
}

/** Wire one harness into a managed server. To run the API and the workers as separate services,
 *  build `SessionService` + `createManagedHttpServer` and `SessionWorker` on their own nodes. */
export function createManagedServer<TContext = unknown>(options: ManagedServerOptions<TContext>): ManagedServer<TContext> {
  const { ownerKey, validateCreate, authorize, basePath, heartbeatMs, maxBodyBytes, ...rest } = options;
  const distributed = rest.deployment === undefined ? rest.work.distributed === true : rest.deployment === "distributed";
  if (rest.broadcaster === undefined && distributed) {
    throw new Error("createManagedServer: a distributed deployment needs a cross-process broadcaster (RedisEventBroadcaster); an in-memory one would drop the events of sessions running on other nodes");
  }
  const broadcaster = rest.broadcaster ?? new MemoryEventBroadcaster();
  const service = new SessionService({ work: rest.work, metadataStore: rest.metadataStore, broadcaster, ownerKey, validateCreate });
  const worker = new SessionWorker<TContext>({ ...rest, broadcaster });
  const http = createManagedHttpServer({ service, authorize, basePath, heartbeatMs, maxBodyBytes });
  return {
    service, worker, http,
    listen: async (port, hostname) => {
      await worker.start();
      await http.listen(port, hostname);
    },
    close: async () => {
      try { await http.close(); } finally { await worker.stop(); }
    },
  };
}
