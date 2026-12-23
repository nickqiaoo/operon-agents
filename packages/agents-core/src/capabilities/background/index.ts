import type { SessionStore } from "../../store/index.ts";
import type { Capability } from "../capability.ts";
import { BackgroundManager } from "./manager.ts";
import type { BackgroundTaskPersistence } from "./persist.ts";
import { StoreBackgroundTaskPersistence } from "./persist.ts";
import { DiskBackgroundTaskPersistence } from "./persist-disk.ts";
import { backgroundStopTool, backgroundOutputTool } from "./tools.ts";
import { monitorTool } from "./monitor-tool.ts";

export { BackgroundManager } from "./manager.ts";
export { taskOutputRef } from "../../tool/background-task.ts";
export type {
  BackgroundManagerOptions,
  BackgroundManagerRuntime,
  BackgroundTaskOutputDelta,
  BackgroundTaskOutputSnapshot,
} from "./manager.ts";
export type { StallWatchdogTiming } from "./stall-watchdog.ts";
export { CommandBackgroundTask } from "../../tool/command-task.ts";
export { AgentBackgroundTask } from "./agent-task.ts";
export type { AgentBackgroundTaskOptions } from "./agent-task.ts";
export { QuestionBackgroundTask } from "./question-task.ts";
export type { QuestionBackgroundTaskOptions } from "./question-task.ts";
export { WorkflowBackgroundTask } from "./workflow-task.ts";
export type { WorkflowBackgroundTaskOptions } from "./workflow-task.ts";
export type { CodeRunEvent } from "../../tool/execution/code-output.ts";
export { CodeBackgroundTask } from "./code-task.ts";
export type { CodeBackgroundTaskOptions } from "./code-task.ts";
export { asTaskRegistrar } from "./registrar.ts";
export type { BackgroundTaskRegistrar } from "./registrar.ts";
export { StoreBackgroundTaskPersistence, isPersistedTaskTerminal, isValidPersistedTask } from "./persist.ts";
export type { BackgroundTaskPersistence, PersistedTask } from "./persist.ts";
export { DiskBackgroundTaskPersistence } from "./persist-disk.ts";
export { backgroundListTool, backgroundOutputTool, backgroundStopTool } from "./tools.ts";
export { monitorTool } from "./monitor-tool.ts";
export { MonitorBackgroundTask, LineBatcher, EventLimiter, MONITOR_DEFAULT_TIMING } from "./monitor-task.ts";
export {
  TERMINAL_STATUSES,
  isBackgroundTaskTerminal,
} from "../../tool/background-task.ts";
export type {
  BackgroundTask,
  BackgroundTaskInfo,
  AgentBackgroundTaskInfo,
  CodeBackgroundTaskInfo,
  CommandBackgroundTaskInfo,
  MonitorTaskInfo,
  QuestionBackgroundTaskInfo,
  WorkflowBackgroundTaskInfo,
  McpTaskInfo,
  BackgroundTaskInfoBase,
  BackgroundTaskSink,
  BackgroundTaskSettlement,
  BackgroundTaskSettlementStatus,
  BackgroundTaskStatus,
  TaskOutputSource,
  TaskOutputRef,
  TaskOutputLocation,
} from "../../tool/background-task.ts";

export function backgroundCapability(manager: BackgroundManager = new BackgroundManager()): Capability {
  return {
    name: "background",
    // Enumeration stays a host API (`session.listBackgroundTasks()`). The model already owns
    // every task id it successfully spawned, while cold recovery injects ids whose ack was lost;
    // exposing an unbounded list invites unrelated historical tasks into the reasoning path.
    tools: [backgroundOutputTool(manager), backgroundStopTool(manager), ...(manager.remoteOnly ? [] : [monitorTool()])],
    service: manager,
    openSession: async (ctx) => {
      {
        const { steer, events, store } = ctx;
          // Each task's status is now durably recorded in a dedicated per-task store (disk
          // sessions get the `<sessionDir>/tasks/<id>/` layout; other backends use KV state),
          // so a task orphaned by a dead process can be reconciled to `lost` on reopen. Loading
          // + reconcile happen in the store-cutover step; here we attach the persistence so live
          // spawns start recording. Without a durable store the manager stays purely in memory.
        manager.attach({
          environment: ctx.environment,
          ...(ctx.environments !== undefined && ctx.environments.size > 1
            ? { environments: ctx.environments.entries.map((entry) => entry.environment) }
            : {}),
          steer,
          ...(ctx.inboxFor !== undefined ? { inboxFor: ctx.inboxFor } : {}),
          events,
          sessionId: ctx.sessionId,
          persistence: makeTaskPersistence(store),
          // Shard-backed output (a sub-agent's conversation) is read back from here rather than
          // copied into the task, so the manager needs the log itself, not just the task store.
          ...(store !== undefined ? { store } : {}),
        });
        // Load prior-process task records so reconcile (triggered on first run via
        // session.reconcileSubagents) can reclassify any that were left non-terminal.
        await manager.loadFromDisk();
      }
    },
    hooks: {
      shouldContinueAfterStop: async ({ address, isRootAgent, signal }) =>
        isRootAgent || address === undefined ? undefined : { continue: await manager.holdForOwnedTasks(address, signal) },
    },
    // Only releases the event subscription taken at open. Running tasks are deliberately NOT
    // stopped here: closing a session releases resources, it does not cancel work, and `attach`
    // is last-writer-wins anyway.
    closeSession: () => {
      manager.detachRuntime();
    },
  };
}

/** Disk sessions co-locate the task store under their home dir; every other
 *  backend persists task status through KV state. No store → no persistence (in-memory only). */
function makeTaskPersistence(store: SessionStore | undefined): BackgroundTaskPersistence | undefined {
  if (store === undefined) return undefined;
  const dir = store.storageDir?.();
  return dir !== undefined ? new DiskBackgroundTaskPersistence(dir) : new StoreBackgroundTaskPersistence(store);
}
