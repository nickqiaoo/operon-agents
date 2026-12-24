import type { ToolRunContext } from "../tool/types.ts";
import type { McpAnswers, McpCallResult, McpInputs, McpTaskHandle } from "./client.ts";
import { followTask } from "./follow-task.ts";
import { inputAnswers, requestInput } from "./input.ts";
import { McpSessionLostError } from "./sdk-transport.ts";
import type { MCPServer } from "./server.ts";
import type { MCPCallToolOptions, MCPToolResult } from "./types.ts";
import type { McpSessionRuntime } from "./session-service.ts";
import { isToolSuspendSignal } from "../conversation/interruption.ts";

/** Persisted with a suspended call and handed back when it resumes. */
interface Continuation {
  server: string;
  fingerprint?: string;
  tool: string;
  pending: McpInputs;
  state?: unknown;
  remote?: McpTaskHandle;
  round: number;
}

const receipt = (taskId: string): MCPToolResult => ({
  content: [{ type: "text", text: "MCP task running in background. task_id: " + taskId + ". The result will arrive automatically. Do not repeat this call." }],
});

/**
 * One MCP tool call. The request itself runs through `ctx.runTask`, so it can move to the
 * background like any other call. If the server answers with a task of its own, that remote job
 * is registered separately: it needs no local executor, which is why a server can track it too.
 */
export async function executeMcpTool(
  server: MCPServer, name: string, args: Record<string, unknown> | null, options: MCPCallToolOptions,
  ctx: ToolRunContext, runtime?: McpSessionRuntime,
  /** The same server on a new connection, for a call that found its session gone. */
  renew?: (signal: AbortSignal) => Promise<MCPServer | undefined>,
): Promise<MCPToolResult> {
  const resumed = ctx.resumed?.state as Continuation | undefined;
  if (ctx.resumed && (!resumed || resumed.server !== server.name || resumed.tool !== name || resumed.fingerprint !== server.fingerprint)) {
    throw new Error("MCP server or tool changed since the input request");
  }
  ctx.signal.throwIfAborted();
  let live = server;
  let client = live.clientView;
  let round = resumed?.round ?? 0;
  let interacting = false;
  let attached = () => true;
  let remote = resumed?.remote;
  const answer = async (pending: McpInputs, signal: AbortSignal, state?: unknown): Promise<McpAnswers> => {
    interacting = true;
    const responses = await runtime?.answer(server.name, pending, signal, remote?.taskId) ?? await requestInput(pending, ctx, signal);
    if (responses) {
      interacting = false;
      return inputAnswers(pending, responses);
    }
    if (ctx.nested || !attached()) throw new Error("No responder for MCP input");
    return ctx.suspend({ kind: "mcp", display: { server: server.name, tool: name, pending } },
      { server: server.name, fingerprint: server.fingerprint, tool: name, pending, state, remote, round } satisfies Continuation);
  };
  const callOnce = async (call: MCPCallToolOptions): Promise<McpCallResult> => client ? await client.tools.call(name, args, call)
    : { type: "complete", result: await live.callTool(name, args, call) };
  const request = async (signal: AbortSignal): Promise<McpCallResult> => {
    let next = resumed ? inputAnswers(resumed.pending, ctx.resumed?.answer) : undefined;
    if (remote && next) {
      if (!client?.tasks) throw new Error("Cannot resume a remote task on this server");
      await client.tasks.update(remote.taskId, next, signal);
      return { type: "task", task: remote };
    }
    let requestState = resumed?.state;
    while (++round <= 8) {
      const call = { ...options, signal, inputResponses: next, requestState };
      const outcome = await callOnce(call).catch(async (error: unknown) => {
        // The server did not run it, so it is safe to send again. Once.
        if (!(error instanceof McpSessionLostError) || renew === undefined) throw error;
        const renewed = await renew(signal).catch(() => undefined);
        signal.throwIfAborted();
        if (renewed === undefined) throw error;
        live = renewed;
        client = live.clientView;
        return callOnce(call);
      });
      if (outcome.type !== "input_required") return outcome;
      requestState = outcome.requestState;
      next = Object.keys(outcome.inputRequests).length ? await answer(outcome.inputRequests, signal, requestState) : {};
    }
    throw new Error("MCP input round limit exceeded");
  };

  const tracker = runtime?.background && runtime.options.foregroundOnly !== true &&
    !ctx.nested && (!ctx.address || ctx.address === "main") && !resumed?.remote ? runtime : undefined;
  // The session can end the request without the task being stopped (see McpWork.release).
  const connection = new AbortController();
  const ms = server.autoBackgroundMs ?? runtime?.options.autoBackgroundMs;
  const current = () => runtime ? runtime.client(server.name, server.fingerprint) : client;
  try {
    const response = await ctx.runTask<McpCallResult>({
      detachable: tracker !== undefined,
      ...(tracker && ms && ms > 0 && { deadline: { ms, then: "detach" as const } }),
      canDetach: () => interacting ? "input" : true,
      output: { kind: "existing" },
      run: (isAttached, stop) => {
        attached = isAttached;
        return request(AbortSignal.any([stop, connection.signal]));
      },
      adapter: ({ wait }) => tracker!.adopt(server, name, ctx, { request: wait, controller: connection }),
    });
    if (response.kind === "detached") return receipt(response.taskId);
    const result = response.value;
    if (result.type === "complete") return result.result;
    if (result.type === "input_required") throw new Error("Unresolved MCP input");
    remote = result.task;
    if (tracker?.background?.hasCapacity() && !ctx.signal.aborted) return receipt(tracker.track(server, name, ctx, remote));
    return await followTask(current, remote, ctx.signal, { answer: inputs => answer(inputs, ctx.signal) });
  } catch (error) {
    if (remote && !isToolSuspendSignal(error) && ctx.signal.aborted) await current()?.tasks?.cancel(remote.taskId).catch(() => {});
    throw error;
  }
}
