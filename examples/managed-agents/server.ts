/**
 * A real managed-agents composition root. HTTP resources, the long-lived session event
 * stream and client protocol live in `operon-managed-agents`; this file only supplies the
 * application-specific Agent, session repository and execution environment.
 */
import { mkdirSync } from "node:fs";
import { ConsoleSink, DiskSessionRepository, sinkLogger } from "operon-agents/advanced";
import { createServerHarness, LocalEnvironment } from "operon-agents";
import {
  createManagedServer,
  DiskManagedSessionStore,
  ManagedUnauthorizedError,
  MemorySessionWork,
  StaticEnvironmentRegistry,
} from "operon-managed-agents/server";

const PORT = Number(process.env.PORT ?? 8088);
const MODEL = process.env.MODEL ?? "anthropic/claude-opus-4-8";
const API_KEY = process.env.MANAGED_API_KEY;
const HOME = new URL("./.agent-home/", import.meta.url).pathname;
const WORK = new URL("./workspace/", import.meta.url).pathname;
mkdirSync(WORK, { recursive: true });

// This demo uses disk storage and an explicit workspace. Production hosts can inject
// their repository and bind a sandbox or leave sessions fileless.
const repository = new DiskSessionRepository(HOME);
const harness = await createServerHarness({
  config: {
    workDir: WORK,
    defaults: {
      model: MODEL,
      appendSystemPrompt: "Use the tools to inspect and edit the workspace; explain what you do.",
      permission: { mode: "workspace" },
    },
  },
  infrastructure: () => ({
    sessionRepository: repository,
    logger: sinkLogger(new ConsoleSink({ write: (line) => process.stdout.write(`${line}\n`) })),
  }),
});

const metadataStore = new DiskManagedSessionStore(
  new URL("./.agent-home/managed/", import.meta.url).pathname,
);
const environments = new StaticEnvironmentRegistry({
  workspace: {
    workDir: WORK,
    environment: ({ sessionId }) => {
      const directory = new URL(`./workspace/${sessionId}/`, import.meta.url).pathname;
      mkdirSync(directory, { recursive: true });
      return new LocalEnvironment(directory);
    },
  },
});
// The API and a worker in one process, joined only by the stores: the service appends sent events
// to the work table and wakes their session; the worker claims woken sessions and pulls them.
//
// Across nodes, use SQL metadata and work tables, a shared, fenced sessionRepository on the
// harness (PostgreSQL or Redis) and a `RedisEventBroadcaster`; to scale the two apart, build
// `SessionService` + `createManagedHttpServer` and `SessionWorker` as separate services.
const managed = createManagedServer({
  harness,
  metadataStore,
  environments,
  work: new MemorySessionWork(),
  // This example has one demo account. A production authenticator returns the verified
  // user ID for each request, including event streams.
  authorize(request) {
    if (API_KEY !== undefined && request.headers.authorization !== `Bearer ${API_KEY}`) {
      throw new ManagedUnauthorizedError();
    }
    return { userId: "demo" };
  },
});
await managed.listen(PORT);

console.error(`operon managed agents listening on http://localhost:${PORT}/v1`);
console.error(`model=${MODEL} environment=workspace`);
if (API_KEY === undefined) console.error("warning: MANAGED_API_KEY is unset; HTTP API has no authentication");

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void managed.close().finally(() => process.exit(0));
  });
}
