// The state of a conversation being worked on: its history, queued input, progress and pauses, and
// the types of the hooks around it. What drives it is in `../loop/`, reached through `Runner`.
export type { ExecutionUsage } from "./turn.ts";
export type * from "./types.ts";
export { MaxStepsExceededError, isMaxStepsExceededError, isAbortError } from "./errors.ts";
export { SteerBus, renderSteerText, steerOriginToPromptOrigin, buildSteerMessage, steerQueuedRecord, steerMessageFromRecord } from "./steer.ts";
export type { SteerOrigin, SteerMessage, SteerContent, SteerContentPart, SteerBusOptions, SteerChannel, SteerReceipt, SteerOptions, SteerEnqueueListener, NowFn, SteerDiscardReason } from "./steer.ts";
export {
  INTERRUPTION_STATE_KEY,
  INTERRUPTION_STATE_VERSION,
  applyInterruptionAnswers,
  flattenPendingInterrupts,
  getInterruptionState,
  parseInterruptionState,
} from "./interruption.ts";
export type {
  AgentDefinitionReference,
  InterruptAnswer,
  InterruptionAnchor,
  InterruptionExecution,
  InterruptionFrame,
  InterruptionPhase,
  InterruptionState,
  PendingRunInterrupt,
} from "./interruption.ts";
// source of truth lives in the log; `replayContext` rebuilds it on resume.
export { ConversationContext, replayContext, summaryMessage } from "./context.ts";
export type { ConversationContextOptions, CompactionApply } from "./context.ts";
