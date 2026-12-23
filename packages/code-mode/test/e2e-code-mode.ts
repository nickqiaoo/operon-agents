/**
 * Code Mode end to end: a faux model writes a program, RunCode runs it in QuickJS, and every
 * `tools.X()` inside it goes through the engine's own tool pipeline — events, permissions and
 * all. The runtime's own behaviour is `e2e-runtime.ts`; this is the seam between the two.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarness, createLocalHarness, LocalEnvironment } from "operon-agents";
import type { AgentEvent, ExtensionDefinition, HarnessSession, SessionConfig } from "operon-agents";
import type { ToolSchema } from "operon-agents/advanced";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "../../agents/test/faux.ts";
import { codeMode, DEFAULT_DIRECT_TOOLS, RUN_CODE_NAME } from "../src/index.ts";
import type { CodeModeOptions, RunCodeApprovalRequest, RunCodeDetails } from "../src/index.ts";

const checks: Array<[string, boolean]> = [];
function check(label: string, ok: boolean): void {
  checks.push([label, ok]);
  console.log(ok ? `✅ ${label}` : `❌ ${label}`);
}

/**
 * Stand-in MCP servers: tools named the way the framework names MCP tools (`mcp__<server>__<tool>`).
 * Each returns its own name and the `id` it was called with.
 */
function fakeMcp(servers: Readonly<Record<string, readonly string[]>>): ExtensionDefinition {
  return {
    id: "fake-mcp",
    session(api) {
      for (const [server, actions] of Object.entries(servers)) {
        for (const action of actions) {
          const name = `mcp__${server}__${action}`;
          api.registerTool({
            name,
            description: `${action.replaceAll("_", " ")} on ${server}. Returns the item as text; fails when the id is unknown.`,
            parameters: { type: "object", properties: { id: { type: "string", description: "Identifier of the item to act on" } }, required: ["id"] },
            execute: (args: unknown) => `${name}:${String((args as { id?: unknown }).id)}`,
          });
        }
      }
    },
  };
}

/**
 * Tools with machine-readable results, the way an MCP server that declares `outputSchema` offers
 * them: `list_issues` sends `structuredContent` beside its text; `get_stats` declares a schema but
 * sends only the JSON as text (what older servers do). `calls` counts real executions.
 */
function issueTracker(calls: { count: number }): ExtensionDefinition {
  return {
    id: "issue-tracker",
    session(api) {
      api.registerTool({
        name: "mcp__tracker__list_issues",
        description: "List the issues of a repository.",
        parameters: { type: "object", properties: { repo: { type: "string" } }, required: ["repo"] },
        outputSchema: {
          type: "object",
          properties: {
            issues: {
              type: "array",
              items: { type: "object", properties: { number: { type: "number" }, state: { type: "string", enum: ["open", "closed"] } }, required: ["number", "state"] },
            },
          },
          required: ["issues"],
        },
        execute: () => {
          calls.count += 1;
          return { content: [{ type: "text", text: "#12 open, #15 closed" }], structured: { issues: [{ number: 12, state: "open" }, { number: 15, state: "closed" }] } };
        },
      });
      api.registerTool({
        name: "mcp__tracker__get_stats",
        description: "Issue counts of a repository.",
        parameters: { type: "object", properties: {} },
        outputSchema: { type: "object", properties: { open: { type: "number" } } },
        execute: () => '{"open": 1}',
      });
    },
  };
}

/** Registered AFTER codeMode, so it sees the request codeMode rewrote. */
function requestSpy(seen: { tools?: readonly ToolSchema[] }): ExtensionDefinition {
  return {
    id: "request-spy",
    session(api) {
      api.on("model.request", (event) => {
        seen.tools = event.request.tools;
        return undefined;
      });
    },
  };
}

const textOf = (event: Extract<AgentEvent, { type: "tool.result" }>): string =>
  event.result.content.filter((part) => part.type === "text").map((part) => part.text).join("");

async function main(): Promise<void> {
  const faux = registerFauxProvider();
  const root = mkdtempSync(join(tmpdir(), "code-mode-"));
  const work = join(root, "work");
  mkdirSync(work);
  // RunCode writes task logs through the session environment. Keep them in this fixture.
  class TestEnvironment extends LocalEnvironment {
    override gethome(): string { return root; }
  }
  const resolveBindings = () => ({ model: faux.getChatModel(), environment: new TestEnvironment(work) });
  writeFileSync(join(work, "a.txt"), "hello world\n");
  writeFileSync(join(work, "b.txt"), "nothing here\n");
  writeFileSync(join(work, "c.txt"), "hello again\n");

  /** One harness per scenario: a program, the events it produced, the request the model saw. */
  const scenario = async (
    options: CodeModeOptions,
    permission: NonNullable<SessionConfig["permission"]>,
    program: string,
    setup?: (session: HarnessSession) => void,
    extensions: readonly ExtensionDefinition[] = [],
  ) => {
    const seen: { tools?: readonly ToolSchema[] } = {};
    const harness = createHarness({
      resolveBindings,
      extensions: [...extensions, codeMode(options), requestSpy(seen)],
      config: { workDir: work, defaults: { permission } },
    });
    const session = await harness.sessions.create();
    setup?.(session);
    const events: AgentEvent[] = [];
    session.onEvent((event) => { events.push(event); });
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall(RUN_CODE_NAME, { code: program, description: "Run the program" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("done", { stopReason: "stop" }),
    ]);
    const result = await session.prompt("go");
    await harness.close();
    const parent = events.find(
      (event): event is Extract<AgentEvent, { type: "tool.call.started" }> =>
        event.type === "tool.call.started" && event.toolName === RUN_CODE_NAME && event.parentToolCallId === undefined,
    );
    const parentResult = events.find(
      (event): event is Extract<AgentEvent, { type: "tool.result" }> => event.type === "tool.result" && event.toolCallId === parent?.toolCallId,
    );
    const nested = events.filter((event) => "parentToolCallId" in event && event.parentToolCallId === parent?.toolCallId);
    const runCode = seen.tools?.find((tool) => tool.name === RUN_CODE_NAME);
    return { result, events, parent, parentResult, nested, seen, runCode };
  };

  // ── A program sweeps three files in one call ──
  {
    const s = await scenario({ hide: "none" }, { mode: "yolo" }, `const files = ["a.txt", "b.txt", "c.txt"];
const texts = await Promise.all(files.map((f) => tools.Read({ path: f })));
const hits = files.filter((_, i) => texts[i].includes("hello"));
console.log(\`checked \${files.length}\`);
return { hits };`);
    const text = s.parentResult === undefined ? "" : textOf(s.parentResult);
    const details = s.parentResult?.result.details as RunCodeDetails | undefined;
    check("sweep: the turn completes and the model answers", s.result.output === "done");
    check("sweep: the program's logs and return value come back as the tool result", text.includes("checked 3") && text.includes('"a.txt"') && text.includes('"c.txt"') && !text.includes('"b.txt"'));
    check("sweep: the return value leads, console lines follow under Logs:", text.startsWith("{") && text.endsWith("Logs:\nchecked 3"));
    check("sweep: the result is not an error", s.parentResult?.isError === false);
    const starts = s.nested.filter((event) => event.type === "tool.call.started");
    const results = s.nested.filter((event) => event.type === "tool.result");
    check("sweep: each tools.Read() is a nested tool.call.started under the RunCode call", starts.length === 3 && starts.every((event) => event.type === "tool.call.started" && event.toolName === "Read"));
    check("sweep: each nested call gets its own tool.result", results.length === 3 && results.every((event) => event.type === "tool.result" && !event.isError));
    check("sweep: nested call ids derive from the parent's", starts.every((event) => event.toolCallId.startsWith(`${s.parent?.toolCallId ?? "?"}:code:`)));
    check("sweep: details carry the dispatch trace", details?.dispatches.length === 3 && details.dispatches.every((d) => d.name === "Read" && d.ok) && details.toolCalls === 3 && !details.truncated);
    check("request: RunCode's description carries declarations for this turn's tools", (s.runCode?.description.includes("declare const tools: {") ?? false) && (s.runCode?.description.includes("Read(args: {") ?? false) && (s.runCode?.description.includes("Bash(args: {") ?? false));
    check("request: RunCode does not declare itself", !(s.runCode?.description.includes("RunCode(args") ?? true));
    check("request: under `hide: \"none\"`, the direct tools are still offered", (s.seen.tools?.some((tool) => tool.name === "Read") ?? false) && (s.seen.tools?.some((tool) => tool.name === "Bash") ?? false));
  }

  // ── `maxParallel` holds while calls finish at different times and new ones start meanwhile ──
  {
    let inside = 0, peak = 0, total = 0;
    const slow: ExtensionDefinition = {
      id: "slow",
      session(api) {
        api.registerTool({
          schema: { name: "Slow", description: "Wait.", parameters: { type: "object", properties: { ms: { type: "number" } }, required: ["ms"] } },
          resolve: (args) => ({
            accesses: [],
            run: async () => {
              peak = Math.max(peak, ++inside);
              total += 1;
              await new Promise((resolve) => setTimeout(resolve, (args as { ms: number }).ms));
              inside -= 1;
              return { content: [{ type: "text", text: "ok" }] };
            },
          }),
        });
      },
    };
    const s = await scenario({ hide: "none", limits: { maxParallel: 2 } }, { mode: "yolo" }, `const chain = async (ms) => { for (let i = 0; i < 4; i++) await tools.Slow({ ms: ms + i }); };
await Promise.all([1, 3, 5, 7, 2].map(chain));
return "finished";`, undefined, [slow]);
    check("parallel: every queued call runs", total === 20 && s.parentResult !== undefined && textOf(s.parentResult).includes("finished"));
    check(`parallel: never more than the limit at once, and it is used (peak ${String(peak)})`, peak === 2);
  }

  // ── A program wrapped in a function nobody calls is told so, not "completed" ──
  {
    const reply = async (program: string): Promise<string> => {
      const { parentResult } = await scenario({ hide: "none" }, { mode: "yolo" }, program);
      return parentResult === undefined ? "" : textOf(parentResult);
    };
    const read = `return await tools.Read({ path: "a.txt" });`;
    for (const program of [
      `async () => {\n  ${read}\n}`,
      `// check the file\nasync (): Promise<string> => {\n  ${read}\n};`,
      `(async () => {\n  ${read}\n})`,
      `async function main() {\n  ${read}\n}`,
    ]) {
      check(`uncalled function: the result says nothing ran (${JSON.stringify(program.slice(0, 24))})`, (await reply(program)).startsWith("Nothing ran:"));
    }
    check("uncalled function: a program that called a tool and returned nothing is unaffected", (await reply(`const go = async () => { await tools.Read({ path: "a.txt" }); };\nawait go();`)) === "(RunCode completed with no output)");
    check("uncalled function: a plain program without output is unaffected", (await reply(`const n = [1, 2].map((x) => { return x; });`)) === "(RunCode completed with no output)");
  }

  // ── A denied tool is a catchable ToolCallError inside the program ──
  {
    const s = await scenario(
      {},
      { mode: "manual", rules: [{ decision: "deny", scope: "project", pattern: "Bash", reason: "no shell" }] },
      `try { await tools.Bash({ command: "echo hi" }); return "ran" } catch (e) { return { name: e.name, tool: e.toolName, msg: e.message } }`,
      (session) => session.setApprovalHandler(async () => ({ decision: "approved" })),
    );
    const text = s.parentResult === undefined ? "" : textOf(s.parentResult);
    check("deny: the nested call is refused by the permission rule and the program catches it", text.includes('"name": "ToolCallError"') && text.includes('"tool": "Bash"'));
    check("deny: the nested tool.result is an error", s.nested.some((event) => event.type === "tool.result" && event.isError));
    check("deny: the RunCode call itself succeeds", s.parentResult?.isError === false && s.result.output === "done");
    check("deny: RunCode is control flow — the approver was never asked about it", !s.events.some((event) => event.type === "turn.paused"));
  }

  // ── No live approver: the program pauses; the user answers later, from another process; the
  //    program continues without repeating what it already did ──
  {
    const home = mkdtempSync(join(tmpdir(), "code-mode-home-"));
    const tracker = { count: 0 };
    const open = () =>
      createLocalHarness({
    resolveBindings,
    homeDir: home,
    extensions: [issueTracker(tracker), codeMode({ hide: "none" })],
    config: { workDir: work, defaults: { permission: { mode: "manual", rules: [{ decision: "allow", scope: "project", pattern: "mcp__tracker__list_issues" }] } } }
  });
    let harness = await open();
    const session = await harness.sessions.create();
    const sessionId = session.id;
    const before: AgentEvent[] = [];
    session.onEvent((event) => { before.push(event); });
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall(RUN_CODE_NAME, {
          code: `const a = await tools.Read({ path: "a.txt" });
const listed = await tools.mcp__tracker__list_issues({ repo: "x" });
await tools.Bash({ command: "echo approved > out.txt" });
const c = await tools.Read({ path: "c.txt" });
return { a: a.includes("hello"), c: c.includes("again"), issues: listed.issues.length };`,
          description: "Read, write, read",
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("done", { stopReason: "stop" }),
    ]);
    let result = await session.prompt("go");
    const pending = result.status === "interrupted" ? result.interruptions[0] : undefined;
    const request = pending?.kind === "input" ? (pending.request as { kind?: string; display?: RunCodeApprovalRequest }) : undefined;
    check("pause: the run interrupts instead of failing the call", result.status === "interrupted" && result.interruptions?.length === 1);
    check(
      "pause: the pending item is an input request shaped as the nested call's approval",
      request?.kind === "approval" && request.display?.toolName === "Bash" && request.display.sequence === 3 && request.display.approvalRule.startsWith("Bash(") && request.display.program === "Read, write, read",
    );
    check("pause: the call before it ran once, the call after it not at all", before.filter((event) => event.type === "tool.call.started" && event.toolName === "Read").length === 1 && !existsSync(join(work, "out.txt")));
    check("pause: the RunCode call is reported suspended", before.some((event) => event.type === "tool.suspended" && event.toolName === RUN_CODE_NAME));

    // "Process 2": a fresh harness over the same home, the session reopened from disk.
    await session.close();
    await harness.close();
    harness = await open();
    const reopened = await harness.sessions.resume(sessionId);
    const after: AgentEvent[] = [];
    reopened.onEvent((event) => { after.push(event); });
    faux.setResponses([fauxAssistantMessage("done", { stopReason: "stop" })]);
    result = await reopened.respond({ [pending!.approvalId]: { kind: "input", data: { decision: "approved" } } });
    const finished = after.find(
      (event): event is Extract<AgentEvent, { type: "tool.result" }> => event.type === "tool.result" && event.toolName === RUN_CODE_NAME && event.parentToolCallId === undefined,
    );
    const details = finished?.result.details as RunCodeDetails | undefined;
    const text = finished === undefined ? "" : textOf(finished);
    check("resume: the run completes and the model answers", result.status === "completed" && result.output === "done");
    check("resume: the approved call ran", existsSync(join(work, "out.txt")));
    check("resume: the calls before the pause were replayed, not repeated", details?.replayed === 2 && details.dispatches[0]?.replayed === true && after.filter((event) => event.type === "tool.call.started" && event.toolName === "Read").length === 1);
    check("resume: the program's result is complete", text.includes('"a": true') && text.includes('"c": true') && details?.divergedAt === undefined);
    check("resume: a structured result is replayed as the object it was, not its text", text.includes('"issues": 2') && tracker.count === 1);
    await reopened.close();
    await harness.close();
    rmSync(home, { recursive: true, force: true });
  }

  // ── A rejection reaches the program as a catchable error, and the call never runs ──
  {
    const home = mkdtempSync(join(tmpdir(), "code-mode-home-"));
    const harness = await createLocalHarness({
    resolveBindings,
    homeDir: home,
    extensions: [codeMode({ hide: "none" })],
    config: { workDir: work, defaults: { permission: { mode: "manual" } } }
  });
    const session = await harness.sessions.create();
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall(RUN_CODE_NAME, {
          code: `try { await tools.Bash({ command: "echo no > rejected.txt" }); return "ran" } catch (e) { return { name: e.name, msg: e.message } }`,
          description: "Try a write",
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("done", { stopReason: "stop" }),
    ]);
    let result = await session.prompt("go");
    const pending = result.status === "interrupted" ? result.interruptions[0] : undefined;
    check("reject: the run paused for the approval", result.status === "interrupted" && pending !== undefined);
    const after: AgentEvent[] = [];
    session.onEvent((event) => { after.push(event); });
    result = await session.respond({ [pending!.approvalId]: { kind: "input", data: { decision: "rejected", feedback: "not on this box" } } });
    const finished = after.find(
      (event): event is Extract<AgentEvent, { type: "tool.result" }> => event.type === "tool.result" && event.toolName === RUN_CODE_NAME && event.parentToolCallId === undefined,
    );
    const text = finished === undefined ? "" : textOf(finished);
    check("reject: the program catches a ToolCallError carrying the user's feedback", result.status === "completed" && text.includes('"name": "ToolCallError"') && text.includes("not on this box"));
    check("reject: the rejected call never ran", !existsSync(join(work, "rejected.txt")));
    await session.close();
    await harness.close();
    rmSync(home, { recursive: true, force: true });
  }

  // A real program and a later model turn share the same session output source.
  {
    const harness = createHarness({
    resolveBindings,
    extensions: [codeMode({ hide: "none" })],
    config: { workDir: work, defaults: { permission: { mode: "yolo" } } }
  });
    const session = await harness.sessions.create();
    const events: AgentEvent[] = [];
    session.onEvent((event) => { events.push(event); });
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall(RUN_CODE_NAME, {
          code: `console.log("starting");\nconst out = await tools.Bash({ command: "sleep 0.3 && echo slow-result" });\nconsole.log("finished");\nreturn out.trim();`,
          description: "A slow program",
          run_in_background: true,
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("done", { stopReason: "stop" }),
    ]);
    const result = await session.prompt("go");
    const parentResult = events.find(
      (event): event is Extract<AgentEvent, { type: "tool.result" }> => event.type === "tool.result" && event.toolName === RUN_CODE_NAME && event.parentToolCallId === undefined,
    );
    const details = parentResult?.result.details as RunCodeDetails | undefined;
    check("background: a program asked to run there is not put down to the user", parentResult !== undefined && textOf(parentResult).startsWith(`Moved to background task ${details?.taskId}.`));
    check("background: the call returns at once with a task id", result.output === "done" && details?.movedToBackground === true && typeof details.taskId === "string");
    const taskId = details?.taskId ?? "";
    const task = await session.background!.wait(taskId, 5000);
    check("background: the task is a code task that completes on its own", task?.kind === "code" && task.status === "completed");
    const output = await session.background!.readOutput(taskId, 16 * 1024);
    check("background: a program has a dedicated record shard and no file receipt",
      task?.outputRef?.kind === "code-run" && !!parentResult && textOf(parentResult).includes("BackgroundOutput") && !textOf(parentResult).includes("output_log:"));
    check("background: the records carry console lines, nested call outcomes and the result", output.content.includes("starting") && output.content.includes("tools.Bash -> ok") && output.content.includes("finished") && output.content.includes("--- result ---") && output.content.includes("slow-result"));
    check("background: nested calls still went through the engine", events.some((event) => event.type === "tool.call.started" && event.toolName === "Bash" && event.parentToolCallId !== undefined));
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("BackgroundOutput", { task_id: taskId }), { stopReason: "toolUse" }),
      fauxAssistantMessage("read", { stopReason: "stop" }),
    ]);
    await session.prompt("read the program output");
    const readback = events.find((event): event is Extract<AgentEvent, { type: "tool.result" }> =>
      event.type === "tool.result" && event.toolName === "BackgroundOutput");
    check("background: the model can retrieve its exact output using only the task id",
      !!readback && !readback.result.isError && textOf(readback).includes("next_cursor: r:") && textOf(readback).includes(output.content.trimEnd()));
    await harness.close();
  }

  // ── A running program can be moved to the background; console lines stream as progress meanwhile ──
  {
    const harness = createHarness({
    resolveBindings,
    extensions: [codeMode({ hide: "none" })],
    config: { workDir: work, defaults: { permission: { mode: "yolo" } } }
  });
    const session = await harness.sessions.create();
    const events: AgentEvent[] = [];
    let executionId: string | undefined;
    let requested: Promise<{ moved: boolean }> | undefined;
    session.onEvent((event) => {
      events.push(event);
      if (event.type === "tool.detachable" && event.toolName === RUN_CODE_NAME) executionId = event.executionId;
      if (event.type === "tool.progress" && event.toolName === RUN_CODE_NAME && event.update.text === "tick\n" && executionId && !requested) {
        requested = session.background!.requestDetach(event.toolCallId, executionId);
      }
    });
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall(RUN_CODE_NAME, {
          code: `console.log("tick");\nawait tools.Bash({ command: "sleep 0.6" });\nconsole.log("tock");\nreturn "late";`,
          description: "A program that outlives the turn",
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("done", { stopReason: "stop" }),
    ]);
    const result = await session.prompt("go");
    const parentResult = events.find(
      (event): event is Extract<AgentEvent, { type: "tool.result" }> => event.type === "tool.result" && event.toolName === RUN_CODE_NAME && event.parentToolCallId === undefined,
    );
    const details = parentResult?.result.details as RunCodeDetails | undefined;
    check("detach: the tool announced it could be detached, and was", !!executionId && (await requested)?.moved === true && details?.movedToBackground === true && result.output === "done");
    check("detach: the result says the user moved it", parentResult !== undefined && textOf(parentResult).startsWith(`Moved to background task ${details?.taskId} by the user.`));
    const stdout = events.flatMap(event => event.type === "tool.progress" && event.toolName === RUN_CODE_NAME && event.update.kind === "stdout" ? [event.update.text] : []);
    check("detach: console lines include their delimiters and stop streaming after transfer", stdout.includes("tick\n") && !stdout.includes("tock\n"));
    const taskId = details?.taskId ?? "";
    const task = await session.background!.wait(taskId, 5000);
    const output = await session.background!.readOutput(taskId, 16 * 1024);
    check("detach: each phase and the final answer appear only once", ["tick", "tock", "late", "--- result ---"].every(token => output.content.split(token).length === 2));
    check("detach: the program kept running after the turn ended and its result reached the log", task?.status === "completed" && output.content.includes("tock") && output.content.includes("late"));
    await harness.close();
  }

  // ── `hide: "all"`: the direct surface shrinks; everything else is reachable through the program ──
  {
    const s = await scenario({ hide: "all" }, { mode: "yolo" }, `return (await tools.Read({ path: "a.txt" })).includes("hello")`);
    const text = s.parentResult === undefined ? "" : textOf(s.parentResult);
    const offered = s.seen.tools?.map((tool) => tool.name) ?? [];
    check("hide all: the model is offered RunCode and the keep-set, nothing else", offered.includes(RUN_CODE_NAME) && offered.every((name) => DEFAULT_DIRECT_TOOLS.includes(name)) && !offered.includes("Read"));
    check("hide all: hidden tools are still callable from a program", text.trim() === "true");
    check("hide all: declarations carry full descriptions, parameters included", (s.runCode?.description.includes("Relative paths resolve") ?? false) && (s.runCode?.description.includes("reachable ONLY through this program") ?? false));
  }

  // ── `exclude`: a tool kept out of programs is neither declared nor bound ──
  {
    const s = await scenario({ hide: "none", exclude: ["Bash"] }, { mode: "yolo" }, `let read; try { tools.Bash } catch (e) { read = e.message } return { bash: "Bash" in tools, listed: ALL_TOOLS.some((t) => t.name === "Bash"), read }`);
    const text = s.parentResult === undefined ? "" : textOf(s.parentResult);
    check("exclude: the tool is absent from the program's world", text.includes('"bash": false') && text.includes('"listed": false'));
    check("exclude: reading it throws, pointing at the discovery globals", text.includes("tools.Bash does not exist.") && text.includes("ALL_TOOLS lists every tool"));
    check("exclude: and from the declarations", !(s.runCode?.description.includes("Bash(args") ?? true));
  }

  // ── A broken program is an error result the model can repair ──
  {
    const s = await scenario({ hide: "none" }, { mode: "yolo" }, `const a = 1\nconst b = ;\nreturn a`);
    const text = s.parentResult === undefined ? "" : textOf(s.parentResult);
    check("syntax: the failure names the kind and the line", s.parentResult?.isError === true && text.startsWith("RunCode failed (syntax at line 2)"));
    check("syntax: the turn goes on", s.result.output === "done");
  }

  // ── `hide: "catalog"` (the default): MCP tools leave the request; RunCode declares a budgeted slice; searchTools finds the rest ──
  {
    const filler = Array.from({ length: 40 }, (_, i) => `report_${String(i).padStart(2, "0")}_with_a_rather_long_name`);
    const mcp = fakeMcp({ github: ["list_issues", "create_issue", "get_pull_request"], analytics: filler });
    const s = await scenario(
      { catalogBudget: 400 }, // the default hides the catalog
      { mode: "yolo" },
      `const found = await searchTools("github issue");
const one = await searchTools({ query: "pull request", limit: 1 });
const listed = await tools["mcp__github__list_issues"]({ id: "7" });
return { names: found.map((f) => f.name), declaration: found[0].declaration, brief: found[0].description, one: one.map((f) => f.name), listed };`,
      undefined,
      [mcp],
    );
    const text = s.parentResult === undefined ? "" : textOf(s.parentResult);
    const offered = s.seen.tools?.map((tool) => tool.name) ?? [];
    const description = s.runCode?.description ?? "";
    check("catalog: MCP tools leave the request, the built-ins and RunCode stay", offered.includes(RUN_CODE_NAME) && offered.includes("Read") && offered.includes("Bash") && !offered.some((name) => name.startsWith("mcp__")));
    check("catalog: the description declares a partial slice and says how to find the rest", description.includes("PARTIAL") && description.includes("of 43 declared") && description.includes("searchTools("));
    check("catalog: the slice is picked across servers, not filled by the biggest one", description.includes("mcp__github__") && description.includes("mcp__analytics__"));
    check("catalog: the slice stays near its budget", description.length < 6000);
    check("catalog: built-ins are not part of the catalog", !description.includes("Read(args"));
    check("catalog: searchTools ranks by intent", text.includes('"mcp__github__list_issues"') && text.includes('"mcp__github__create_issue"') && !text.includes('"names": [\n    "mcp__analytics'));
    check("catalog: searchTools returns a full declaration, parameter docs included", text.includes("Identifier of the item to act on"));
    check("catalog: a searchTools match carries the description an ALL_TOOLS entry has", /"brief": "[a-z ]+ on github\. Returns the item as text/.test(text));
    check("catalog: searchTools honours a limit", /"one": \[\s*"mcp__github__get_pull_request"\s*\]/.test(text));
    check("catalog: a tool missing from the request is still callable from a program", text.includes("mcp__github__list_issues:7"));
  }

  // ── A tool that declares `outputSchema` resolves to its structured result, typed from the schema ──
  {
    const tracker = { count: 0 };
    const s = await scenario(
      {},
      { mode: "yolo" },
      `const listed = await tools.mcp__tracker__list_issues({ repo: "x" });
const stats = await tools.mcp__tracker__get_stats();
const file = await tools.Read({ path: "a.txt" });
console.log("note");
return { open: listed.issues.filter((i) => i.state === "open").map((i) => i.number), stats: stats.open, file: typeof file };`,
      undefined,
      [issueTracker(tracker)],
    );
    const text = s.parentResult === undefined ? "" : textOf(s.parentResult);
    const description = s.runCode?.description ?? "";
    const nestedText = s.nested.find((event): event is Extract<AgentEvent, { type: "tool.result" }> => event.type === "tool.result" && event.toolName === "mcp__tracker__list_issues");
    check("structured: the declaration's return type comes from outputSchema", description.includes('mcp__tracker__list_issues(args: { repo: string }): Promise<{ issues: { number: number; state: "open" | "closed" }[] }>;'));
    check("structured: a tool without one still resolves to its text", text.includes('"file": "string"'));
    check("structured: the program reads the object's fields directly", /"open": \[\s*12\s*\]/.test(text) && s.parentResult?.isError === false);
    check("structured: a schema with only JSON text resolves to the parsed object", text.includes('"stats": 1'));
    check("structured: the model-facing nested result is still the tool's text", nestedText !== undefined && textOf(nestedText) === "#12 open, #15 closed");
    check("structured: outputSchema never reaches the model", !(s.seen.tools?.some((tool) => tool.outputSchema !== undefined) ?? true));
  }

  // ── A tool name that is not an identifier (a server called `plugin-linear`) gets a script name ──
  {
    const s = await scenario(
      { hide: "none" },
      { mode: "yolo" },
      `const a = await tools.mcp__plugin_linear__list_teams({ id: "1" });
const b = await tools["mcp__plugin-linear__list_issues"]({ id: "2" });
let split; try { await tools.mcp__plugin-linear__list_teams({ id: "3" }) } catch (e) { split = e.message }
let near; try { await tools.list_issues({ id: "4" }) } catch (e) { near = e.message }
const found = await searchTools("list teams");
return { a, b, split, near, found: found[0].name, listed: ALL_TOOLS.filter((t) => t.name.includes("linear")).map((t) => t.name), keys: Object.keys(tools).filter((k) => k.includes("linear")) };`,
      undefined,
      [fakeMcp({ "plugin-linear": ["list_teams", "list_issues", "get_attachment", "delete_attachment"] })],
    );
    const text = s.parentResult === undefined ? "" : textOf(s.parentResult);
    const value = (JSON.parse(text.split("\n\nLogs:")[0] ?? "{}") ?? {}) as { a?: string; b?: string; split?: string; near?: string; found?: string; listed?: string[]; keys?: string[] };
    const nestedNames = s.nested.filter((event) => event.type === "tool.call.started").map((event) => (event.type === "tool.call.started" ? event.toolName : ""));
    check("script name: declared with '_' for '-'", (s.runCode?.description.includes("  mcp__plugin_linear__list_teams(args: {") ?? false) && !(s.runCode?.description.includes('"mcp__plugin-linear') ?? true));
    check("script name: callable by it, and by the real name in brackets", value.a === "mcp__plugin-linear__list_teams:1" && value.b === "mcp__plugin-linear__list_issues:2");
    check("script name: the nested call goes out under the real name", nestedNames.length === 2 && nestedNames.every((name) => name.startsWith("mcp__plugin-linear__")));
    check("script name: ALL_TOOLS, searchTools and Object.keys list the script name", value.found === "mcp__plugin_linear__list_teams" && value.listed?.length === 4 && value.listed.every((name) => name.startsWith("mcp__plugin_linear__")) && value.keys?.length === 4 && value.keys.every((name) => name.startsWith("mcp__plugin_linear__")));
    check("guard: a name cut at its '-' says why and lists the names to write instead", (value.split?.includes('tools.mcp__plugin does not exist: the "-" after it') ?? false) && (value.split?.includes("tools.mcp__plugin_linear__list_teams") ?? false) && !(value.split?.includes('tools["mcp__plugin-linear') ?? true));
    check("guard: near misses rank by how much of the name matches", /Did you mean tools\.mcp__plugin_linear__list_issues[?,]/.test(value.near ?? ""));
  }

  // ── Mistakes that come from guessing: a wrong tool name, a field that is not there ──
  {
    const s = await scenario({ hide: "none" }, { mode: "yolo" }, `try { await tools.read({ path: "a.txt" }); return "ran" } catch (e) { return e.message }`);
    const text = s.parentResult === undefined ? "" : textOf(s.parentResult);
    check("guard: an unknown tool throws at once, naming the close match", text.includes("tools.read does not exist. Did you mean tools.Read?"));
    const guessed = await scenario({ hide: "none" }, { mode: "yolo" }, `const r = JSON.parse("{}");\nreturn r.items.length`);
    const failure = guessed.parentResult === undefined ? "" : textOf(guessed.parentResult);
    check("hint: reading a property of undefined points at the declarations", failure.startsWith("RunCode failed (exception") && failure.includes("cannot read property 'length' of undefined") && failure.includes("Hint:") && failure.includes("searchTools result"));
  }

  // ── The context report counts what was sent: the catalog RunCode took out is not in it ──
  {
    const harness = createHarness({
    resolveBindings,
    extensions: [fakeMcp({ github: ["list_issues", "create_issue"] }), codeMode()],
    config: { workDir: work, defaults: { permission: { mode: "yolo" } } }
  });
    const session = await harness.sessions.create();
    faux.setResponses([fauxAssistantMessage("hi", { stopReason: "stop" })]);
    await session.prompt("hello");
    const breakdown = session.getContextBreakdown();
    await harness.close();
    check("report: MCP tools hidden behind RunCode count nothing", breakdown?.toolsMcp.tokens === 0);
    check("report: RunCode, catalog included, counts with the built-ins", (breakdown?.toolsBuiltin.tokens ?? 0) > 0);
  }

  // ── `catalog` with everything inside the budget declares it all ──
  {
    const s = await scenario({}, { mode: "yolo" }, `return 1`, undefined, [fakeMcp({ github: ["list_issues", "create_issue"] })]);
    const description = s.runCode?.description ?? "";
    check("catalog: a small catalog is declared complete", description.includes("(complete)") && !description.includes("PARTIAL") && description.includes("mcp__github__create_issue("));
  }

  // ── `catalog` steps aside when the model defers natively, and when there is nothing to hide ──
  {
    const nativeDeferral: ExtensionDefinition = {
      id: "native-deferral",
      session(api) {
        // What the toolset adds when the model defers its catalog: only the decision is under test here.
        api.registerTool({ name: "SearchTool", description: "Load deferred tools.", parameters: { type: "object", properties: {} }, execute: () => "" });
      },
    };
    const deferred = await scenario({}, { mode: "yolo" }, `return 1`, undefined, [fakeMcp({ github: ["list_issues"] }), nativeDeferral]);
    const offered = deferred.seen.tools?.map((tool) => tool.name) ?? [];
    check("catalog: with SearchTool in the request RunCode is withheld and nothing else changes", !offered.includes(RUN_CODE_NAME) && offered.includes("mcp__github__list_issues"));
    const empty = await scenario({}, { mode: "yolo" }, `return 1`);
    check("catalog: with no catalog tools RunCode is withheld", !(empty.seen.tools?.some((tool) => tool.name === RUN_CODE_NAME) ?? true));
  }

  // ── A live approver answers a nested call in place: no pause, the program just waits ──
  for (const decision of ["approved", "rejected"] as const) {
    const harness = createHarness({
    resolveBindings,
    extensions: [codeMode({ hide: "none" })],
    config: { workDir: work, defaults: { permission: { mode: "manual" } } }
  });
    const session = await harness.sessions.create();
    const events: AgentEvent[] = [];
    session.onEvent((event) => { events.push(event); });
    const asked: Array<{ readonly toolCallId: string; readonly toolName: string; readonly announced: boolean }> = [];
    session.setApprovalHandler(async (request) => {
      const announced = events.some((event) => event.type === "tool.call.started" && event.toolCallId === request.toolCallId && event.parentToolCallId !== undefined);
      asked.push({ toolCallId: request.toolCallId, toolName: request.toolName, announced });
      const offer = events.find((event): event is Extract<AgentEvent, { type: "tool.detachable" }> =>
        event.type === "tool.detachable" && event.toolName === RUN_CODE_NAME);
      const result = offer && await session.background!.requestDetach(offer.toolCallId, offer.executionId);
      check("live " + decision + ": the program stays attached while approval is open", !!result && !result.moved && result.reason === "input");
      return decision === "approved" ? { decision } : { decision, feedback: "not now" };
    });
    const file = `live-${decision}.txt`;
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall(RUN_CODE_NAME, {
          code: `const a = await tools.Read({ path: "a.txt" });
try { await tools.Bash({ command: "echo yes > ${file}" }); } catch (e) { return { caught: e.message } }
return { wrote: true, a: a.includes("hello") };`,
          description: "Read then write",
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("done", { stopReason: "stop" }),
    ]);
    const result = await session.prompt("go");
    await harness.close();
    const parent = events.find((event): event is Extract<AgentEvent, { type: "tool.call.started" }> => event.type === "tool.call.started" && event.toolName === RUN_CODE_NAME);
    const parentResult = events.find((event): event is Extract<AgentEvent, { type: "tool.result" }> => event.type === "tool.result" && event.toolCallId === parent?.toolCallId);
    const text = parentResult === undefined ? "" : textOf(parentResult);
    const bashResult = events.find((event) => event.type === "tool.result" && event.toolName === "Bash");
    check(`live ${decision}: the approver is asked once, about the nested call`, asked.length === 1 && asked[0]?.toolName === "Bash" && asked[0].toolCallId.startsWith(`${parent?.toolCallId ?? "?"}:code:`));
    check(`live ${decision}: the nested call is announced before the question`, asked[0]?.announced === true);
    check(`live ${decision}: the run never pauses`, result.status === "completed" && result.output === "done" && !events.some((event) => event.type === "tool.suspended"));
    if (decision === "approved") {
      check("live approved: the call ran and the program carried on", existsSync(join(work, file)) && text.includes('"wrote": true') && text.includes('"a": true'));
    } else {
      check("live rejected: the program catches the refusal with the user's feedback", !existsSync(join(work, file)) && text.includes('"caught"') && text.includes("not now"));
      check("live rejected: the announced call gets an error result", bashResult !== undefined && bashResult.type === "tool.result" && bashResult.isError);
    }
  }

  rmSync(root, { recursive: true, force: true });
  const failed = checks.filter(([, passed]) => !passed);
  console.log(`\n${String(checks.length - failed.length)}/${String(checks.length)} checks passed`);
  if (failed.length > 0) {
    console.log("❌ FAILED:", failed.map(([label]) => label).join(", "));
    process.exit(1);
  }
  console.log("✅ CODE MODE E2E PASS");
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
