import { systemReminder } from "../capabilities/injection.ts";
import type { ConversationContext } from "../conversation/context.ts";
import type { FrameEnvironments } from "../tool/environment-table.ts";
import { estimateTokens } from "../llm/tokens.ts";
import type { Agent } from "./agent.ts";
import { formatSystemPromptDate, renderInstructionFiles } from "./instruction-context.ts";
import { digestOf, type PromptInputs, type PromptSnapshot, type SystemPromptState } from "./prompt-snapshot.ts";
import { createRunContext, withEnvironmentSection } from "./run-support.ts";
import type { RunState } from "./runner.ts";

export interface ActiveSystemPrompt {
  readonly system: string | undefined;
  /** For the next request to repeat, and to be saved once the request's tools are known. */
  readonly snapshot: PromptSnapshot;
  /** Size of the note about changed instructions, when one was added to the conversation. */
  readonly noteTokens: number;
}

export const INSTRUCTIONS_INJECTOR = "instructions";

/** When the conversation was last compacted: a new prefix begins there. */
export function compactedAt(context: ConversationContext): number | undefined {
  const first = context.messages[0];
  return first !== undefined && context.originOf(first)?.kind === "compaction_summary" ? first.timestamp : undefined;
}

/**
 * The system prompt for this conversation's next request. With `announce`, what changed since the
 * model last saw it goes to the end of the conversation. A turn that has unanswered tool calls
 * cannot take a message there, and leaves it to the next one.
 */
export async function resolveSystemPrompt<TContext>(
  agent: Agent<TContext>,
  state: RunState<TContext>,
  context: ConversationContext,
  environments: FrameEnvironments | undefined,
  announce: boolean,
): Promise<ActiveSystemPrompt> {
  const { session } = state.run;
  const updates = session.instructionUpdates;
  const snapshot = await session.promptSnapshots.load(state.address);
  const saved = snapshot?.system;
  const unreadable = new Set<string>();

  /** Render with `inputs`, or with what is true now. */
  const render = async (inputs?: PromptInputs): Promise<{ text: string | undefined; inputs: PromptInputs; frame?: string }> => {
    let used: PromptInputs = {};
    let frame: string | undefined;
    const text = await agent.resolveInstructions({
      ...createRunContext(state),
      resolveSystemPromptContext: async (own) => {
        const live = await session.resolveSystemPromptContext(state.environment);
        const files = inputs?.files ?? live.instructionFiles.flatMap(({ path, text }) => {
          if (text !== undefined) return [{ path, text }];
          // Not the same as a deleted file: what the conversation already has stands.
          unreadable.add(path);
          return saved?.inputs.files?.filter((file) => file.path === path) ?? [];
        });
        const current = inputs?.files !== undefined ? inputs
          : { date: live.now instanceof Date ? formatSystemPromptDate(live.now) : live.now, additional: own?.roleAdditional };
        used = { date: current.date, additional: current.additional, files };
        if (own?.builtin !== undefined) {
          const { now: _date, agentsMd: _text, instructionFiles: _files, ...place } = live;
          frame = digestOf(JSON.stringify([own.builtin, place, withEnvironmentSection(undefined, environments) ?? ""]));
        }
        return {
          ...live, now: used.date, agentsMd: renderInstructionFiles(files),
          ...(own !== undefined ? { roleAdditional: used.additional } : {}),
        };
      },
    });
    return { text: withEnvironmentSection(text, environments), inputs: used, ...(frame !== undefined ? { frame } : {}) };
  };

  const now = await render();
  let system = now.text;
  const at = compactedAt(context);
  let active: SystemPromptState = {
    inputs: now.inputs, digest: digestOf(now.text),
    ...(now.frame !== undefined ? { builtin: { text: now.text ?? "", frame: now.frame } } : {}),
  };
  // Before the first answer, or right after a compaction, there is no cached prefix to protect.
  const started = snapshot?.compactedAt === at && context.messages.some((message) => message.role === "assistant");
  if (started && saved !== undefined && saved.digest !== active.digest && updates !== "replace") {
    if (saved.builtin !== undefined && saved.builtin.frame === now.frame) {
      // The framework's own template: a new version of it waits like everything else.
      active = saved;
      system = saved.builtin.text;
    } else if (!sameInputs(saved.inputs, now.inputs)) {
      const before = await render(saved.inputs);
      // A different result means the agent itself changed. Its own text is never held back.
      if (digestOf(before.text) === saved.digest) {
        active = saved;
        system = before.text;
      }
    }
  }
  // With another system prompt the request starts anew, and takes the tools as they are.
  const continued = started && saved?.digest === active.digest;
  const next: PromptSnapshot = snapshot !== undefined && continued ? snapshot : { system: active, ...(at !== undefined ? { compactedAt: at } : {}) };

  let noteTokens = 0;
  if (announce && updates !== "keep") {
    let changed = changedParts(context, active.inputs, now.inputs, unreadable);
    // An agent whose prompt leaves AGENTS.md or the date out is not told about them either.
    for (const group of new Set(changed.map((part) => part.group))) {
      if (sameInputs(active.inputs, { ...active.inputs, [group]: now.inputs[group] })) continue;
      const replaced = await render({ ...active.inputs, [group]: now.inputs[group] });
      if (digestOf(replaced.text) === active.digest) changed = changed.filter((part) => part.group !== group);
    }
    if (changed.length > 0) {
      const text = systemReminder([NOTE_INTRO, ...changed.map(({ note }) => note)].join("\n\n"));
      noteTokens = estimateTokens(text);
      context.appendMessage(
        { role: "user", content: [{ type: "text", text }], timestamp: Date.now() },
        { kind: "injection", injectorId: INSTRUCTIONS_INJECTOR, variant: "changed", digests: Object.fromEntries(changed.map(({ key, digest }) => [key, digest])) },
      );
    }
  }
  return { system, snapshot: next, noteTokens };
}

const NOTE_INTRO = "Some of your instructions changed since this conversation started. Each item below replaces its earlier copy, in the system prompt or in a message like this one. Everything else still applies.";

interface ChangedPart {
  readonly key: string;
  readonly group: keyof PromptInputs;
  readonly digest: string | null;
  readonly note: string;
}

/** What is different now from what the model last saw: the latest note about it, else its prompt. */
function changedParts(context: ConversationContext, prompt: PromptInputs, now: PromptInputs, unreadable: ReadonlySet<string>): ChangedPart[] {
  const shown = new Map<string, string | null>();
  const inPrompt = partsOf(prompt);
  for (const [key, text] of inPrompt) shown.set(key, digestOf(text));
  for (const message of context.messages) {
    const origin = context.originOf(message);
    if (origin?.kind !== "injection" || origin.injectorId !== INSTRUCTIONS_INJECTOR) continue;
    for (const [key, digest] of Object.entries(origin.digests ?? {})) shown.set(key, digest);
  }
  const current = partsOf(now);
  const changed: ChangedPart[] = [];
  // This agent does not use any of it.
  if (now.files === undefined) return changed;
  for (const key of new Set([...current.keys(), ...shown.keys()])) {
    const path = key.startsWith(FILE) ? key.slice(FILE.length) : undefined;
    const group = path !== undefined ? "files" : key as "date" | "additional";
    if (path !== undefined && unreadable.has(path)) continue;
    const text = current.get(key);
    const digest = text === undefined ? null : digestOf(text);
    if (digest === (shown.get(key) ?? null)) continue;
    changed.push({ key, group, digest, note: buildNote(group, path, text, inPrompt.get(key)) });
  }
  return changed;
}

const FILE = "file:";

function partsOf(inputs: PromptInputs): Map<string, string> {
  const parts = new Map<string, string>();
  if (inputs.date) parts.set("date", inputs.date);
  for (const { path, text } of inputs.files ?? []) parts.set(FILE + path, text);
  if (inputs.additional) parts.set("additional", inputs.additional);
  return parts;
}

function buildNote(group: keyof PromptInputs, path: string | undefined, text: string | undefined, before: string | undefined): string {
  if (group === "date") return `Today's date is now ${text ?? "unknown"}.`;
  if (path !== undefined) return text === undefined ? `${path} is gone. Its instructions no longer apply.` : `Contents of ${path}:\n${text}`;
  // This text has no name in the prompt, so point at it by how it begins.
  const opening = before?.trim().split("\n", 1)[0]!.slice(0, 120);
  if (text === undefined) return opening ? `The instructions beginning "${opening}" no longer apply.` : "The additional instructions you were given later no longer apply.";
  return `${opening ? `The instructions beginning "${opening}" now read` : "Additional instructions"}:\n${text}`;
}

function sameInputs(a: PromptInputs, b: PromptInputs): boolean {
  const [left, right] = [partsOf(a), partsOf(b)];
  return left.size === right.size && [...left].every(([key, text]) => right.get(key) === text);
}
