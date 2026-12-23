import { testRunner, openTestSession } from "./faux.ts";
import { rejects } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "./faux.ts";
import {
  BackgroundManager,
  backgroundCapability,
  createWorktree,
  DiskSessionStore,
  defineAgent,
  defineModel,
  LocalEnvironment,
  type Message,
  Runner,
  Session,
  SessionProjection,
  writeTextFile,
} from "../index.ts";

const checks: Array<[string, boolean]> = [];
function check(label: string, ok: boolean, extra = ""): void {
  checks.push([label, ok]);
  console.log(ok ? `✅ ${label}` : `❌ ${label} ${extra}`);
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
}

// ─────────────────────────────────────────────────────────────────────────────
// Part A — createWorktree (business logic over environment.exec + withCwd) on a real repo
// ─────────────────────────────────────────────────────────────────────────────
async function testWorktree(): Promise<void> {
  const repo = mkdtempSync(join(tmpdir(), "wf-repo-"));
  try {
    git(repo, "init", "-q");
    git(repo, "config", "user.email", "t@t");
    git(repo, "config", "user.name", "t");
    writeFileSync(join(repo, "README.md"), "hi");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "init");

    const environment = new LocalEnvironment(repo);

    // Dirty worktree → kept for inspection.
    const wt = await createWorktree(environment, { label: "alpha" });
    check("createWorktree returns a handle in a git repo", wt !== null);
    if (wt) {
      check("worktree cwd exists on disk", existsSync(wt.cwd));
      check("scoped environment getcwd() == worktree cwd", wt.environment.getcwd() === wt.cwd);
      await writeTextFile(wt.environment, "scratch.txt", "isolated");
      check("write via scoped environment lands IN the worktree", existsSync(join(wt.cwd, "scratch.txt")));
      check("write does NOT touch the main repo", !existsSync(join(repo, "scratch.txt")));
      await wt.cleanup();
      check("dirty worktree kept after cleanup (has uncommitted scratch.txt)", existsSync(wt.cwd));
    }

    // Clean worktree → removed on cleanup.
    const wt2 = await createWorktree(environment, { label: "beta" });
    check("second worktree created", wt2 !== null);
    if (wt2) {
      await wt2.cleanup();
      check("clean worktree removed on cleanup", !existsSync(wt2.cwd));
    }

    // Optional setup returns null; explicitly requested isolation reports the Git error.
    const nonRepo = mkdtempSync(join(tmpdir(), "wf-norepo-"));
    try {
      const ns = new LocalEnvironment(nonRepo);
      check("createWorktree returns null outside a git repo", (await createWorktree(ns)) === null);
      await rejects(createWorktree(ns, { required: true }), /Cannot create an isolated worktree.*not a git repository/is);
      git(nonRepo, "init", "-q");
      await rejects(createWorktree(ns, { required: true }), /Cannot create an isolated worktree.*HEAD/is);
    } finally {
      rmSync(nonRepo, { recursive: true, force: true });
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Part B — Background execution: run_in_background returns a task_id, the workflow
// runs detached on the BackgroundManager, and its completion notice carries the result.
// ─────────────────────────────────────────────────────────────────────────────
function taskIdFrom(messages: readonly Message[]): string | undefined {
  const blob = JSON.stringify(messages);
  return /task_id:\s*([a-zA-Z0-9_-]+)/.exec(blob)?.[1];
}

function toolResultText(messages: readonly Message[]): string {
  return messages
    .filter((message) => message.role === "toolResult")
    .flatMap((message) => message.content)
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
}

async function testBackground(dropOutcome = false): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "wf-bg-"));
  try {
    const store = new DiskSessionStore(join(root, "s"));
    const mgr = new BackgroundManager();
    const session = await openTestSession({ store, background: mgr, capabilities: [backgroundCapability(mgr)] });
    const runner = testRunner({ background: mgr, capabilities: [backgroundCapability(mgr)] });
    const faux = registerFauxProvider();
    const model = faux.getChatModel()!;
    const worker = defineAgent({ name: "worker", model, instructions: "Do." });
    const mainAgent = defineAgent({ name: "main", model, instructions: "Coord.", subagents: [worker] });

    const append = store.appendRecord.bind(store);
    store.appendRecord = async record => {
      if (dropOutcome && record.type === "custom" && record.name === "wf_journal"
        && (record.data as { type: string }).type === "outcome") throw new Error("journal offline");
      return append(record);
    };

    // A zero-agent script so the background run consumes no faux responses — keeps
    // the response queue deterministic between parent and the detached workflow.
    const script = ["export const meta = { name: 'bg-demo', description: 'bg' }", "log('working')", "return [{ answer: 99 }, 'a'.repeat(9000), '尾巴']"].join("\n");

    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("Workflow", { script, run_in_background: true }), { stopReason: "toolUse" }),
      fauxAssistantMessage("launched", { stopReason: "stop" }),
    ]);

    const r = await runner.run(mainAgent, "run in background", { session });
    faux.unregister();
    check("parent run completes immediately", r.status === "completed", r.status);

    const taskId = taskIdFrom(r.messages);
    check("Workflow returned a task_id (background mode)", taskId !== undefined, JSON.stringify(r.messages).slice(0, 160));

    if (taskId !== undefined) {
      const task = await mgr.wait(taskId, 3000);
      check("background workflow reached completed", task?.status === "completed", String(task?.status));
      const preview = task?.kind === "workflow" ? task.result ?? "" : "";
      check("long workflow notices are bounded", preview.includes("truncated") && preview.length <= 8000);
      const output = (await mgr.readOutput(taskId, 16 * 1024)).content;
      check("the task reads its workflow journal", output.includes("workflow: bg-demo"), output.slice(0, 200));
      check("the script's own log() narration is recorded", output.includes("working"), output.slice(0, 200));
      if (dropOutcome) {
        check("a missing outcome marks output incomplete without failing the run", task?.outputIncomplete === true && preview.includes("incomplete"));
        check("a missing journal result is not advertised as available", !preview.includes("BackgroundOutput") && !output.includes("尾巴"));
      } else {
        check("long workflow notices point to BackgroundOutput", preview.includes("BackgroundOutput") && !preview.includes(".log"));
        check("journal carries the run's outcome", output.includes("outcome: completed"), output.slice(0, 200));
        check("journal keeps the full result", output.includes('{"answer":99}') && output.includes("尾巴"));
        const first = await mgr.readOutputDelta(taskId, undefined, 8192);
        const second = await mgr.readOutputDelta(taskId, first.nextCursor, 8192);
        check("incremental reads cross a large outcome exactly once", first.hasMore === true && first.content + second.content === output);
      }
    }
    await session.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testFailedWorkflowClosesItsJournal(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "wf-failed-"));
  try {
    const store = new DiskSessionStore(join(root, "s"));
    const mgr = new BackgroundManager();
    const session = await openTestSession({ store, background: mgr, capabilities: [backgroundCapability(mgr)] });
    const runner = testRunner({ background: mgr, capabilities: [backgroundCapability(mgr)] });
    const faux = registerFauxProvider();
    const model = faux.getChatModel()!;
    const worker = defineAgent({ name: "worker", model, instructions: "Do." });
    const mainAgent = defineAgent({ name: "main", model, instructions: "Coord.", subagents: [worker] });
    const script = ["export const meta = { name: 'failed-demo', description: 'fails' }", "throw new Error('boom')"].join("\n");
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("Workflow", { script, run_in_background: true }), { stopReason: "toolUse" }),
      fauxAssistantMessage("launched", { stopReason: "stop" }),
    ]);
    const result = await runner.run(mainAgent, "run failed workflow", { session });
    faux.unregister();
    const taskId = taskIdFrom(result.messages);
    check("failed workflow still returns a task id", taskId !== undefined);
    if (taskId !== undefined) {
      const info = await mgr.wait(taskId, 3000);
      check("failed workflow maps to task failed", info?.status === "failed", String(info?.status));
      const output = (await mgr.readOutput(taskId, 16 * 1024)).content;
      check("failed workflow journal has a terminal outcome", output.includes("outcome: failed") && output.includes("boom"), output);
      const projection = await SessionProjection.attach({ id: session.id, store, events: session.events });
      check("failed workflow projection is no longer live", info?.kind === "workflow" && projection.snapshot().workflows.find((run) => run.runId === info.runId)?.live === false);
      projection.detach();
    }
    await session.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testStorelessWorkflowIsRejected(): Promise<void> {
  const mgr = new BackgroundManager();
  const faux = registerFauxProvider();
  const model = faux.getChatModel()!;
  const worker = defineAgent({ name: "worker", model, instructions: "Do." });
  const mainAgent = defineAgent({ name: "main", model, instructions: "Coord.", subagents: [worker] });
  const script = ["export const meta = { name: 'storeless', description: 'x' }", "return 1"].join("\n");
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("Workflow", { script, run_in_background: true }), { stopReason: "toolUse" }),
    fauxAssistantMessage("handled", { stopReason: "stop" }),
  ]);
  const result = await testRunner({ background: mgr, capabilities: [backgroundCapability(mgr)] }).run(mainAgent, "go");
  faux.unregister();
  check(
    "storeless workflow is rejected before a task id is issued",
    toolResultText(result.messages).includes("requires a durable session store") && mgr.list(false).length === 0,
  );
}

async function main(): Promise<void> {
  await testWorktree();
  await testBackground();
  await testBackground(true);
  await testFailedWorkflowClosesItsJournal();
  await testStorelessWorkflowIsRejected();
  const failed = checks.filter(([, ok]) => !ok);
  console.log(`\n${failed.length === 0 ? "ALL PASS" : "FAILURES"}: ${checks.length - failed.length}/${checks.length}`);
  if (failed.length > 0) process.exit(1);
}

await main();
