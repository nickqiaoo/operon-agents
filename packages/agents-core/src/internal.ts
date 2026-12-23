/**
 * `operon-agents-core/internal` — low-level engine plumbing.
 *
 * NOT part of the stable public API and NOT re-exported from the main `operon-agents-core`
 * (or `operon-agents`) surface. These are implementation internals — model retry,
 * tool calls and their scheduling, the store blob/migration/index machinery, capability
 * assembly, and file-op / shell-rule helpers — exposed on a dedicated subpath for advanced
 * embedders. No stability guarantees; prefer the main surface.
 */

// ── loop: model retry and tool calls ─────────────────────────────────────────
export { streamWithRetry, DEFAULT_MAX_RETRIES_PER_STEP } from "./llm/retry.ts";
export type { StreamWithRetryInput, StreamWithRetryResult, StepRetryingEvent, StepResetEvent } from "./llm/retry.ts";
export { runCalls } from "./tool/execution/tool-call.ts";
export type { ToolCallInput, ToolCallStepContext, ToolBatchResult } from "./tool/execution/tool-call.ts";
export { ToolScheduler } from "./tool/execution/scheduler.ts";
export type { ToolCallTask } from "./tool/execution/scheduler.ts";

// ── tool: validation messages ────────────────────────────────────────────────
export { describeIssues } from "./tool/describe-issues.ts";

// ── store: blobs, wire migration, disk catalog ───────────────────────────────
export { assertSessionLease, leasedStore } from "./store/lock.ts";
export { acquireLocalFileLock } from "./store/local-file-lock.ts";
export { BlobStore, diskBlobIO, isBlobRef, offloadRecord, rehydrateRecord } from "./store/blob-store.ts";
export type { BlobStoreOptions, BlobIO } from "./store/blob-store.ts";
export { WIRE_PROTOCOL_VERSION, WIRE_VERSION_KEY, RECORD_MIGRATIONS, migrateRecord } from "./store/migrate.ts";
export type { RecordMigration } from "./store/migrate.ts";
export { encodeWorkdirKey, normalizeWorkDir, slugifyWorkDirName } from "./store/workdir-key.ts";
export { sessionCatalogPath, appendSessionCatalogRecord, readSessionCatalog } from "./store/session-catalog.ts";
export type { DiskSessionCatalogEntry, DiskSessionCatalogRecord } from "./store/session-catalog.ts";

// ── tool: file-op and shell-rule helpers, SSH transport internals ────────────
export { decodeText } from "./tool/support/environment-ops.ts";
export {
  matchesBashRule,
  matchWildcardPattern,
  permissionRuleExtractPrefix,
  scanShellCommand,
  singleCommandMatchesRule,
  stripSafeEnvPrefix,
} from "./tool/support/bash-rule-match.ts";
export { SshProcess, buildSshExecCommand, sshShellQuote } from "./tool/environment-ssh.ts";

// ── agent: test-only hooks ────────────────────────────────────────────────────
export { setSessionCloseTimeoutsForTest } from "./agent/session.ts";

// ── capabilities: the assembler (Runner-internal wiring) ─────────────────────
export { assembleCapabilities, AssembledCapabilities } from "./capabilities/assembler.ts";
export type { AssembleCapabilitiesOptions } from "./capabilities/assembler.ts";
export { withProviderHooks } from "./agent/compose-hooks.ts";

// ── testing: wiring helpers (a flat options bag → session options / context) ─────────────────
export {
  sessionOptionsFrom,
  testRunner,
  openTestSession,
  testSessionContext,
  testProvisionContext,
  testRunContext,
  provisionCapability,
  testToolCall,
} from "./testing.ts";
export type { TestSessionWiring, TestRunnerOptions, TestSessionOptions, TestCapabilityHandle, TestToolCallOptions } from "./testing.ts";

// ── recovery and redaction details ───────────────────────────────────────────
export { closeOrphanedTurns, recoverOrphanedTurns } from "./agent/lifecycle-recovery.ts";
export { REDACTED_EMAIL, REDACTED_URL, REDACTED_PATH } from "./telemetry/redact.ts";

export { readSessionInterruption, readSessionSettings, type PermissionState as StoredPermissionState } from "./agent/session.ts";
