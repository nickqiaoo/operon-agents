/**
 * The last word on how much text one tool result puts in the conversation.
 *
 * Tools that know their output bound it themselves and better (a page of a file, a match limit).
 * This catches every other source of text at the one point they all pass — MCP servers, a host's
 * own tools, a hook that rewrote a result — and after the hooks, so that what is saved is what the
 * hooks let through.
 */
import type { Environment } from "../environment.ts";
import { writeTextFile } from "../support/environment-ops.ts";
import { clipMiddle } from "../support/clip-text.ts";
import { toolOutputPath } from "../task-log.ts";
import type { ToolResult } from "../types.ts";

/** Above what `Read` may return for one page, so a tool's own limit is the one that applies. */
export const MAX_TOOL_RESULT_CHARS = 120_000;

/** Shorten an oversized result, leaving the whole text in a file the agent can read. */
export async function limitToolResult(result: ToolResult, environment: Environment | undefined): Promise<ToolResult> {
  const total = result.content.reduce((sum, part) => sum + (part.type === "text" ? part.text.length : 0), 0);
  if (total <= MAX_TOOL_RESULT_CHARS) return result;
  const text = result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
  let where = "The full text could not be saved; ask for less at a time (a page, a narrower query).";
  const path = environment === undefined ? undefined : toolOutputPath(environment);
  if (path !== undefined) {
    try {
      await writeTextFile(environment!, path, text);
      where = `The full text was written to ${path} — use Read with a line range, or Grep, to see the rest.`;
    } catch {
      // Unwritable home, quota: the model is told, and still has both ends of the text.
    }
  }
  return {
    ...result,
    content: [
      { type: "text", text: `${clipMiddle(text, MAX_TOOL_RESULT_CHARS)}\n\n[Output truncated from ${String(text.length)} characters. ${where}]` },
      ...result.content.filter((part) => part.type !== "text"),
    ],
  };
}
