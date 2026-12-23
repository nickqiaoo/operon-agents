import type { BackgroundManager } from 'operon-agents/advanced';

type OutputManager = Pick<BackgroundManager, 'outputSource' | 'getTask'>;

function tail(text: string, bytes: number): string {
  const encoded = Buffer.from(text);
  let start = Math.max(0, encoded.length - bytes);
  while (start < encoded.length && (encoded[start]! & 0xc0) === 0x80) start++;
  return encoded.toString('utf8', start);
}

/** A single visible window. A slow read is shared by overlapping refreshes.
 * Large gaps jump straight to the tail rather than replaying unseen history. */
export class TaskOutputWindow {
  readonly taskId: string;
  private readonly maxBytes: number;
  private manager?: OutputManager;
  private cursor?: string;
  private content = '';
  private terminal = false;
  private pending?: Promise<string>;

  constructor(taskId: string, maxBytes: number) {
    this.taskId = taskId;
    this.maxBytes = maxBytes;
  }

  refresh(manager: OutputManager): Promise<string> {
    if (this.manager !== manager) {
      this.manager = manager;
      this.cursor = undefined;
      this.content = '';
      this.terminal = false;
      this.pending = undefined;
    }
    if (this.terminal) return Promise.resolve(this.content);
    if (this.pending) return this.pending;
    const pending = this.load(manager).finally(() => {
      if (this.pending === pending) this.pending = undefined;
    });
    this.pending = pending;
    return pending;
  }

  private async load(manager: OutputManager): Promise<string> {
    const status = manager.getTask(this.taskId)?.status;
    const source = await manager.outputSource(this.taskId);
    if (manager !== this.manager) return this.content;
    const page = this.cursor === undefined ? undefined : await source.read(this.cursor, this.maxBytes);
    if (manager !== this.manager) return this.content;
    if (!page?.followable || page.hasMore) {
      const snapshot = await source.snapshot(this.maxBytes);
      if (manager !== this.manager) return this.content;
      this.content = snapshot.content;
      this.cursor = snapshot.nextCursor;
    } else {
      this.content = page.replace ? page.content : tail(this.content + page.content, this.maxBytes);
      this.cursor = page.nextCursor;
    }
    // If the transition happened during the read the next tick still drains once.
    this.terminal = status !== undefined && status !== 'running';
    return this.content;
  }
}
