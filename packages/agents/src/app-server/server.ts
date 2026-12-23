/**
 * AppServer — exposes a `Harness` over a `JsonRpcTransport` so an external
 * process (any language) can drive it. This is the fifth topology from the design
 * doc: LocalEnvironment + disk store + a stdout EventSink + a stdin reverse-RPC
 * Responder, with the controlling process living outside.
 *
 * The engine is untouched: the server only (1) forwards each session's events as
 * `session/event` notifications and (2) wires `setApprovalHandler` /
 * `setQuestionHandler` to reverse-RPC requests — the cross-process form of the
 * in-process `approvalHandlers` map.
 *
 * Both happen in the harness's open hook (`sessions.onOpened`), so every session the harness opens
 * is wired — one a client asked for, one an extension created, one a teammate's message woke —
 * before it can run, and unwired when that instance closes. Joining concurrent resumes and racing
 * a close are the harness's (`resumeSession` / `closeSession`); nothing here keeps its own table.
 */
import type { AgentEvent, ApprovalResponse, QuestionResult } from "operon-agents-core";
import type { Harness, HarnessSession } from "../harness.ts";
import {
  errorToBody,
  failure,
  type JsonRpcTransport,
  notification,
  request as makeRequest,
  RpcError,
  success,
  toWireSafe,
} from "./codec.ts";
import {
  type ClientCancelRequestParams,
  type ClientRequestApprovalParams,
  type ClientRequestQuestionParams,
  ErrorCode,
  type InitializeParams,
  type InitializeResult,
  INVOKABLE_METHODS,
  type JsonRpcId,
  type JsonRpcRequest,
  type JsonRpcResponse,
  Method,
  PROTOCOL_VERSION,
  type SessionForkParams,
  type SessionFollowUpParams,
  type SessionFollowUpResult,
  type SessionInfo,
  type SessionInvokeParams,
  type SessionNewParams,
  type SessionPromptParams,
  type SessionRespondParams,
  type SessionRef,
  type SessionResumeParams,
  type SessionSnapshotParams,
  type SessionSnapshotResult,
  type SessionSteerParams,
  type SessionSteerResult,
} from "./protocol.ts";
import {
  INVOKABLE,
  InitializeParamsSchema,
  parseParams,
  SessionCancelParamsSchema,
  SessionCloseParamsSchema,
  SessionFollowUpParamsSchema,
  SessionForkParamsSchema,
  SessionInvokeParamsSchema,
  SessionNewParamsSchema,
  SessionPromptParamsSchema,
  SessionRespondParamsSchema,
  SessionResumeParamsSchema,
  SessionSnapshotParamsSchema,
  SessionSteerParamsSchema,
} from "./params.ts";

export interface AppServerOptions {
  /** Any harness: the server only forwards, so the host's context and output types do not matter. */
  readonly harness: Harness<any>;
  readonly transport: JsonRpcTransport;
  readonly serverInfo?: { readonly name: string; readonly version: string };
  /** Diagnostics sink. Never write protocol to this — it is for human logs. */
  readonly log?: (message: string) => void;
}

interface PendingReverse {
  readonly sessionId: string;
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

export class AppServer {
  private readonly harness: Harness<any>;
  private readonly transport: JsonRpcTransport;
  private readonly serverInfo: { readonly name: string; readonly version: string };
  private readonly log: (message: string) => void;

  private initialized = false;
  private clientApproval = false;
  private clientQuestion = false;

  /** Every live session instance this server forwards, with what undoes it. Keyed by INSTANCE: a
   *  session closed and reopened under the same id is a new instance and is wired anew. */
  private readonly wired = new Map<HarnessSession, () => void>();
  private readonly stopWiring: () => void;
  private readonly reversePending = new Map<JsonRpcId, PendingReverse>();
  private reverseSeq = 0;

  constructor(opts: AppServerOptions) {
    this.harness = opts.harness;
    this.transport = opts.transport;
    this.serverInfo = opts.serverInfo ?? { name: "operon-app-server", version: "0.0.0" };
    this.log = opts.log ?? (() => undefined);
    // Sessions opened before this server existed are picked up here; every later one by the hook.
    for (const session of this.harness.sessions.loaded.values()) this.wire(session);
    this.stopWiring = this.harness.sessions.onOpened((session) => this.wire(session));
  }

  /** Run the dispatch loop until the transport closes. */
  async serve(): Promise<void> {
    for await (const message of this.transport.incoming()) {
      // Fire-and-forget: a long-running `session/prompt` must not block reading the
      // next message (cancel / steer / reverse-RPC answers arrive concurrently).
      void this.handleMessage(message);
    }
    await this.shutdown();
  }

  private async shutdown(): Promise<void> {
    for (const pending of this.reversePending.values()) {
      pending.reject(new RpcError(ErrorCode.RequestCancelled, "transport closed"));
    }
    this.reversePending.clear();
    this.stopWiring();
    for (const unwire of [...this.wired.values()]) unwire();
    await this.harness.close();
  }

  // ── Dispatch ────────────────────────────────────────────────────────────────

  private async handleMessage(message: unknown): Promise<void> {
    if (typeof message !== "object" || message === null) return;
    const m = message as Record<string, unknown>;
    const hasMethod = typeof m.method === "string";
    const hasId = typeof m.id === "string" || typeof m.id === "number";

    // A response (no method, has id) is the host answering one of our reverse requests.
    if (!hasMethod && hasId) {
      this.resolveReverse(message as JsonRpcResponse);
      return;
    }
    if (hasMethod && hasId) {
      await this.handleRequest(message as JsonRpcRequest);
      return;
    }
    if (hasMethod) {
      this.handleNotification(m.method as string, m.params);
      return;
    }
  }

  private async handleRequest(req: JsonRpcRequest): Promise<void> {
    try {
      const result = await this.route(req.method, req.params);
      this.transport.send(success(req.id, toWireSafe(result)));
    } catch (error) {
      this.transport.send(failure(req.id, errorToBody(error)));
    }
  }

  private handleNotification(method: string, params: unknown): void {
    // The host can tell us it dropped its end (rare); nothing else expected inbound.
    this.log(`ignoring notification: ${method}${params === undefined ? "" : ""}`);
  }

  private async route(method: string, params: unknown): Promise<unknown> {
    if (method === Method.Initialize) return this.onInitialize(parseParams(InitializeParamsSchema, params));
    if (!this.initialized) throw new RpcError(ErrorCode.NotInitialized, "call initialize first");

    // Method lookup before params: an unknown method is `MethodNotFound` whatever it carries.
    switch (method) {
      case Method.SessionNew:
        return this.onSessionNew(parseParams(SessionNewParamsSchema, params));
      case Method.SessionResume:
        return this.onSessionResume(parseParams(SessionResumeParamsSchema, params));
      case Method.SessionFork:
        return this.onSessionFork(parseParams(SessionForkParamsSchema, params));
      case Method.SessionList:
        return this.harness.sessions.list();
      case Method.SessionClose:
        return this.onSessionClose(parseParams(SessionCloseParamsSchema, params));
      case Method.SessionPrompt:
        return this.onSessionPrompt(parseParams(SessionPromptParamsSchema, params));
      case Method.SessionSnapshot:
        return this.onSessionSnapshot(parseParams(SessionSnapshotParamsSchema, params));
      case Method.SessionRespond:
        return this.onSessionRespond(parseParams(SessionRespondParamsSchema, params));
      case Method.SessionSteer:
        return this.onSessionSteer(parseParams(SessionSteerParamsSchema, params));
      case Method.SessionFollowUp:
        return this.onSessionFollowUp(parseParams(SessionFollowUpParamsSchema, params));
      case Method.SessionCancel:
        return this.onSessionCancel(parseParams(SessionCancelParamsSchema, params));
      case Method.SessionInvoke:
        return this.onSessionInvoke(parseParams(SessionInvokeParamsSchema, params));
      default:
        throw new RpcError(ErrorCode.MethodNotFound, `unknown method: ${method}`);
    }
  }

  // ── Handshake ─────────────────────────────────────────────────────────────

  private onInitialize(params: InitializeParams): InitializeResult {
    this.clientApproval = params.clientCapabilities?.approval ?? false;
    this.clientQuestion = params.clientCapabilities?.question ?? false;
    this.initialized = true;
    // Sessions wired before the client said what it can answer get their handlers now.
    for (const session of this.wired.keys()) this.installHandlers(session);
    return {
      protocolVersion: PROTOCOL_VERSION,
      serverInfo: this.serverInfo,
      permissionModes: this.harness.policy.permission?.allowedModes ?? ["manual", "workspace", "yolo", "auto"],
      invokableMethods: INVOKABLE_METHODS,
    };
  }

  // ── Fleet ───────────────────────────────────────────────────────────────────

  private async onSessionNew(params: SessionNewParams): Promise<SessionInfo> {
    // A client sends data only: names and settings, checked against the harness's policy like any
    // other configuration. Live objects are the host's to provide (`resolveBindings`).
    const config = params.model !== undefined ? { ...params.config, model: params.model } : params.config;
    const session = await this.harness.sessions.create({
      ...(params.workDir !== undefined ? { workDir: params.workDir } : {}),
      ...(params.title !== undefined ? { title: params.title } : {}),
      ...(config !== undefined ? { config } : {}),
      origin: { kind: "remote" },
    });
    return { sessionId: session.id, workDir: session.workDir };
  }

  private async onSessionResume(params: SessionResumeParams): Promise<SessionInfo> {
    // A client reconnecting may find its session mid-run, so this attaches or reopens: a loaded
    // session is returned as it is, a load in flight is joined.
    const session = await this.harness.sessions.resume(params.sessionId);
    return { sessionId: session.id, workDir: session.workDir };
  }

  private async onSessionFork(params: SessionForkParams): Promise<SessionInfo> {
    const session = await this.harness.sessions.fork(params.sessionId, {
      ...(params.title !== undefined ? { title: params.title } : {}),
      ...(params.config !== undefined ? { config: params.config } : {}),
      origin: { kind: "remote" },
    });
    return { sessionId: session.id, workDir: session.workDir };
  }

  private async onSessionClose(params: SessionRef): Promise<Record<string, never>> {
    // Whatever the session is still asking the client is abandoned first, so its run can settle;
    // closing the instance then runs its unwiring (the open hook's cleanup).
    this.rejectReverseForSession(params.sessionId, "session closed");
    await this.harness.sessions.close(params.sessionId);
    return {};
  }

  // ── Run driving ─────────────────────────────────────────────────────────────

  private async onSessionPrompt(params: SessionPromptParams): Promise<unknown> {
    const session = this.requireSession(params);
    // Returns when the run completes; events stream meanwhile. Concurrent prompts
    // queue on the session's run lock (one run at a time) and each gets its own reply.
    return session.prompt(params.input);
  }

  private onSessionSnapshot(params: SessionSnapshotParams): SessionSnapshotResult {
    const session = this.requireSession(params);
    // Synchronous on purpose: the response is written into the same ordered stdout stream
    // as `session/event` notifications, so events notified before it are in the snapshot
    // and events after it are not — the exact-seam contract documented on the protocol type.
    return session.snapshot({
      ...(params.addresses !== undefined ? { addresses: params.addresses } : {}),
      ...(params.maxMessages !== undefined ? { maxMessages: params.maxMessages } : {}),
    });
  }

  private async onSessionRespond(params: SessionRespondParams): Promise<unknown> {
    const session = this.requireSession(params);
    // Continue a run that durably interrupted for approval: apply the answers and resume.
    // Like prompt, resolves when the run reaches its next stop (which may interrupt again).
    return session.respond(params.answers);
  }

  private onSessionSteer(params: SessionSteerParams): SessionSteerResult {
    const session = this.requireSession(params);
    return { accepted: true, steerId: session.steer(params.text).steerId };
  }

  private onSessionFollowUp(params: SessionFollowUpParams): SessionFollowUpResult {
    const session = this.requireSession(params);
    return { accepted: true, steerId: session.followUp(params.text).steerId };
  }

  private onSessionCancel(params: SessionRef): Record<string, never> {
    const session = this.requireSession(params);
    session.cancel();
    // Any in-flight approval/question for this session can never be answered now.
    this.rejectReverseForSession(session.id, "run cancelled");
    return {};
  }

  private async onSessionInvoke(params: SessionInvokeParams): Promise<{ value: unknown }> {
    const session = this.requireSession(params);
    if (!INVOKABLE.has(params.method)) {
      throw new RpcError(ErrorCode.MethodNotFound, `not invokable: ${params.method}`);
    }
    // `"<service>.<op>"` resolves through the session's capability accessor; a bare name is a
    // method on the session. Reading a REQUIRE accessor throws when that capability is not open,
    // which is a legitimate answer for a remote caller — reported as "unavailable", not a crash.
    const dot = params.method.indexOf(".");
    let target: unknown = session;
    let name = params.method;
    if (dot > 0) {
      const service = params.method.slice(0, dot);
      name = params.method.slice(dot + 1);
      try {
        target = (session as unknown as Record<string, unknown>)[service];
      } catch (error) {
        throw new RpcError(ErrorCode.MethodNotFound, `capability unavailable: ${service} (${error instanceof Error ? error.message : String(error)})`);
      }
      if (target === undefined || target === null) {
        throw new RpcError(ErrorCode.MethodNotFound, `capability unavailable: ${service}`);
      }
    }
    const fn = (target as Record<string, unknown>)[name];
    if (typeof fn !== "function") {
      throw new RpcError(ErrorCode.MethodNotFound, `not a method: ${params.method}`);
    }
    const args = [...(params.args ?? [])];
    const value = await (fn as (...a: unknown[]) => unknown).apply(target, args);
    return { value: toWireSafe(value) };
  }

  // ── Per-session wiring: events out, reverse-RPC for approvals/questions ──────

  /** Forward one session instance's events and answer its approvals/questions over the wire.
   *  Returns what undoes it, which the harness runs when that instance closes. */
  private wire(session: HarnessSession): () => void {
    const existing = this.wired.get(session);
    if (existing !== undefined) return existing;
    const unsubscribe = session.onEvent((event: AgentEvent) => {
      this.transport.send(notification(Method.SessionEvent, event));
    });
    const unwire = (): void => {
      if (!this.wired.delete(session)) return;
      unsubscribe();
      // Whatever this instance was still asking the client can never be answered now.
      this.rejectReverseForSession(session.id, "session closed");
    };
    this.wired.set(session, unwire);
    this.installHandlers(session);
    return unwire;
  }

  /** Only what the client declared it can answer: without a handler a run that needs approval
   *  pauses durably instead of asking a client that would not reply. */
  private installHandlers(session: HarnessSession): void {
    if (this.clientApproval) {
      session.setApprovalHandler((req) => this.callClient(Method.ClientRequestApproval, session.id, { sessionId: session.id, request: req } satisfies ClientRequestApprovalParams) as Promise<ApprovalResponse>);
    }
    if (this.clientQuestion) {
      session.setQuestionHandler((req, options) =>
        this.callClient(
          Method.ClientRequestQuestion,
          session.id,
          { sessionId: session.id, request: req } satisfies ClientRequestQuestionParams,
          options?.signal,
        ) as Promise<QuestionResult>,
      );
    }
  }

  // ── Reverse-RPC (server → host request) ─────────────────────────────────────

  private callClient(method: string, sessionId: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) return Promise.reject(new RpcError(ErrorCode.RequestCancelled, "already aborted"));
    const id = `rev-${++this.reverseSeq}`;
    return new Promise<unknown>((resolve, reject) => {
      this.reversePending.set(id, { sessionId, resolve, reject });
      if (signal) {
        const onAbort = (): void => {
          if (!this.reversePending.has(id)) return;
          this.reversePending.delete(id);
          this.transport.send(notification(Method.ClientCancelRequest, { id } satisfies ClientCancelRequestParams));
          reject(new RpcError(ErrorCode.RequestCancelled, "cancelled"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.transport.send(makeRequest(id, method, params));
    });
  }

  private resolveReverse(response: JsonRpcResponse): void {
    const pending = this.reversePending.get(response.id);
    if (!pending) return;
    this.reversePending.delete(response.id);
    if ("error" in response) pending.reject(new RpcError(response.error.code, response.error.message, response.error.data));
    else pending.resolve(response.result);
  }

  private rejectReverseForSession(sessionId: string, reason: string): void {
    for (const [id, pending] of this.reversePending) {
      if (pending.sessionId !== sessionId) continue;
      this.reversePending.delete(id);
      this.transport.send(notification(Method.ClientCancelRequest, { id } satisfies ClientCancelRequestParams));
      pending.reject(new RpcError(ErrorCode.RequestCancelled, reason));
    }
  }

  // ── Helpers ──────────────────────────────────────────────────────────────────

  private requireSession(ref: SessionRef): HarnessSession {
    const session = this.harness.sessions.get(ref.sessionId);
    if (!session) throw new RpcError(ErrorCode.SessionNotFound, `session not found: ${ref.sessionId}`);
    return session;
  }
}
