import type { SessionBindingKey } from "./harness-options.ts";

/** The harness has been closed and can open nothing further. */
export class HarnessClosedError extends Error {
  constructor() {
    super("harness is closed");
    this.name = "HarnessClosedError";
  }
}

/** The harness or session options cannot work as given. */
export class HarnessConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HarnessConfigError";
  }
}

/**
 * A session was created on a live object — a sandbox, a credential provider, an agent built in code —
 * that nobody provides on this open. The harness does not substitute a default: a sandboxed session
 * restored onto the host's own filesystem is not the same session. Provide it through `bindings` or
 * `resolveBindings`.
 */
export class SessionDependencyMissingError extends Error {
  readonly sessionId: string;
  readonly missing: readonly SessionBindingKey[];
  constructor(sessionId: string, missing: readonly SessionBindingKey[]) {
    super(`session "${sessionId}" needs ${missing.join(", ")} provided when it is opened (through \`bindings\` or \`resolveBindings\`); the harness does not substitute a default`);
    this.name = "SessionDependencyMissingError";
    this.sessionId = sessionId;
    this.missing = missing;
  }
}

/** A session's configuration asks for something the harness's policy does not allow. */
export class SessionPolicyViolationError extends Error {
  readonly sessionId: string;
  readonly field: string;
  constructor(sessionId: string, field: string, reason: string) {
    super(`session "${sessionId}": ${reason}`);
    this.name = "SessionPolicyViolationError";
    this.sessionId = sessionId;
    this.field = field;
  }
}

/**
 * `sessions.resume(id, options)` was asked to restore a session that is already loaded. Options
 * cannot be applied to an existing instance without dropping them, so this is refused: attach with
 * `sessions.resume(id)` (no options), or close the session first to restore it differently.
 */
export class SessionAlreadyLoadedError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string) {
    super(`session "${sessionId}" is already loaded, so the options given cannot be applied to it; call sessions.resume(id) without options to get the loaded session, or close it first`);
    this.name = "SessionAlreadyLoadedError";
    this.sessionId = sessionId;
  }
}

/** The same refusal while a load of that session is in flight: `sessions.resume(id)` joins it. */
export class SessionAlreadyLoadingError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string) {
    super(`session "${sessionId}" is already being loaded, so the options given cannot be applied to it; call sessions.resume(id) without options to join that load`);
    this.name = "SessionAlreadyLoadingError";
    this.sessionId = sessionId;
  }
}

/** Another harness-wide operation is in progress. */
export class HarnessBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HarnessBusyError";
  }
}

/** A reshape rendezvous that did not converge in time. Nothing was changed; the sessions that
 *  never reached their run boundary are named so the caller can act on them and retry. */
export class BarrierTimeout extends Error {
  readonly stuckSessionIds: readonly string[];
  constructor(stuckSessionIds: readonly string[]) {
    super(`reshape barrier timed out; still running: ${stuckSessionIds.join(", ")}`);
    this.name = "BarrierTimeout";
    this.stuckSessionIds = stuckSessionIds;
  }
}
