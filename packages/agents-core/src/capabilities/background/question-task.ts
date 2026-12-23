import { errorMessage, isAbortError } from "../../conversation/errors.ts";
import type { ToolResult } from "../../tool/types.ts";
import type { BackgroundTask, QuestionBackgroundTaskInfo, BackgroundTaskInfoBase, BackgroundTaskSink } from "../../tool/background-task.ts";
import type { TextContent } from "../../protocol/index.ts";

export interface QuestionBackgroundTaskOptions {
  readonly questionCount: number;
  readonly parentAddress?: string;
  readonly toolCallId?: string;
}

export class QuestionBackgroundTask implements BackgroundTask {
  readonly kind = "question" as const;
  readonly idPrefix = "question";
  readonly description: string;
  readonly questionCount: number;
  readonly parentAddress?: string;
  readonly toolCallId?: string;
  private readonly run: (signal: AbortSignal) => Promise<ToolResult>;
  private answerText?: string;

  constructor(
    run: (signal: AbortSignal) => Promise<ToolResult>,
    description: string,
    options: QuestionBackgroundTaskOptions,
  ) {
    this.run = run;
    this.description = description;
    this.questionCount = options.questionCount;
    this.parentAddress = options.parentAddress;
    this.toolCallId = options.toolCallId;
  }

  async start(sink: BackgroundTaskSink): Promise<void> {
    try {
      const result = await this.run(sink.signal);
      const output = serializeToolResult(result).trim();
      if (output.length > 0) this.answerText = output;
      await sink.settle({
        status: result.isError === true ? "failed" : "completed",
        stopReason: result.isError === true ? errorStopReason(result) : undefined,
      });
    } catch (error: unknown) {
      if (sink.signal.aborted && isAbortError(error)) {
        await sink.settle({ status: "killed" });
        return;
      }
      await sink.settle({ status: "failed", stopReason: errorMessage(error) });
    }
  }

  toInfo(base: BackgroundTaskInfoBase): QuestionBackgroundTaskInfo {
    return {
      ...base,
      kind: "question",
      questionCount: this.questionCount,
      answer: this.answerText,
    };
  }
}

function serializeToolResult(result: ToolResult): string {
  return result.content
    .filter((part): part is TextContent => part.type === "text")
    .map((part) => part.text)
    .join("");
}

function errorStopReason(result: ToolResult): string | undefined {
  const trimmed = serializeToolResult(result).trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
