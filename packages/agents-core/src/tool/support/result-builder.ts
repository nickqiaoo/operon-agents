import type { ToolResult } from "../types.ts";
import { MiddleClipper } from "./clip-text.ts";

const DEFAULT_MAX_CHARS = 50_000;
const DEFAULT_MAX_LINE_LENGTH = 2000;
const TRUNCATION_MARKER = "[...truncated]";
const TRUNCATION_MESSAGE = "Output is truncated to fit in the message.";

export interface ToolResultBuilderOptions {
  readonly maxChars?: number;
  readonly maxLineLength?: number | null;
}

/** Collects a tool's text output, keeping its beginning and its end when it is too long. */
export class ToolResultBuilder {
  private readonly output: MiddleClipper;
  private readonly maxLineLength: number | null;
  private lineCut = false;

  constructor(options: ToolResultBuilderOptions = {}) {
    this.output = new MiddleClipper(options.maxChars ?? DEFAULT_MAX_CHARS);
    this.maxLineLength = options.maxLineLength === undefined ? DEFAULT_MAX_LINE_LENGTH : options.maxLineLength;
    if (this.maxLineLength !== null && this.maxLineLength <= TRUNCATION_MARKER.length) {
      throw new Error("maxLineLength must be greater than the truncation marker length.");
    }
  }

  get nChars(): number {
    return this.output.length;
  }

  /** Whether anything was dropped. Lets a caller that HAS the full output somewhere — a
   *  command whose stdout was also redirected to a log file — say where, instead of leaving
   *  the model with a truncation notice and no way to see the rest. */
  get truncated(): boolean {
    return this.lineCut || this.output.clipped;
  }

  write(text: string): void {
    for (const line of text.match(/[^\r\n]*(?:\r\n|[\n\r])|[^\r\n]+/g) ?? []) {
      if (this.maxLineLength === null || line.length <= this.maxLineLength) {
        this.output.write(line);
        continue;
      }
      const suffix = TRUNCATION_MARKER + (/[\r\n]+$/.exec(line)?.[0] ?? "");
      this.output.write(line.slice(0, this.maxLineLength - suffix.length) + suffix);
      this.lineCut = true;
    }
  }

  ok(message = "", options: { readonly brief?: string } = {}): ToolResult {
    let note = message;
    if (note.length > 0 && !note.endsWith(".")) note += ".";
    // A success has nothing to add to its own output, unless there is none or some is missing.
    if (!this.truncated && this.output.length > 0) note = "";
    return this.result(note, false, options.brief);
  }

  error(message: string, options: { readonly brief?: string } = {}): ToolResult {
    return this.result(message, true, options.brief);
  }

  private result(message: string, isError: boolean, brief: string | undefined): ToolResult {
    const note = this.truncated ? (message.length === 0 ? TRUNCATION_MESSAGE : `${message} ${TRUNCATION_MESSAGE}`) : message;
    const output = this.output.toString();
    const separator = output.length === 0 || note.length === 0 || output.endsWith("\n") ? "" : "\n";
    return {
      content: [{ type: "text", text: `${output}${separator}${note}` }],
      isError,
      details: { brief, truncated: this.truncated },
    };
  }
}
