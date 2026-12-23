import { isDeepStrictEqual } from "node:util";
import type { MCPTool } from "./types.ts";
import type { McpToolPage } from "./client.ts";

/** One immutable snapshot per connection. Bursts during a read cost one follow-up. */
export class McpToolCatalog {
  private snapshot?: readonly MCPTool[];
  private pending?: Promise<readonly MCPTool[]>;
  private expires = 0;
  private epoch = 0;
  private dirty = false;
  private readonly read: () => Promise<McpToolPage>;
  private readonly cache: boolean;

  constructor(read: () => Promise<McpToolPage>, cache: boolean) {
    this.read = read;
    this.cache = cache;
  }

  reset(): void {
    this.epoch++;
    this.snapshot = undefined;
    this.expires = 0;
    this.pending = undefined;
    this.dirty = false;
  }

  changed(): void {
    this.expires = 0;
    if (this.pending) this.dirty = true;
    else if (this.snapshot) void this.list().catch(() => {});
  }

  list(): Promise<readonly MCPTool[]> {
    if (this.pending) return this.pending;
    if (this.cache && this.snapshot && Date.now() < this.expires) return Promise.resolve(this.snapshot);
    const epoch = this.epoch;
    this.pending = this.refresh(epoch).finally(() => {
      if (this.epoch !== epoch) return;
      this.pending = undefined;
      if (this.dirty) this.changed();
    });
    return this.pending;
  }

  private async refresh(epoch: number): Promise<readonly MCPTool[]> {
    this.dirty = false;
    try {
      const page = await this.read();
      if (epoch !== this.epoch) throw new Error("MCP connection changed during discovery");
      const old = new Map(this.snapshot?.map(tool => [tool.name, tool]));
      const tools = page.tools.map(tool => {
        const previous = old.get(tool.name);
        return previous && isDeepStrictEqual(previous, tool) ? previous : tool;
      });
      if (!this.snapshot || tools.length !== this.snapshot.length || tools.some((tool, i) => this.snapshot![i] !== tool)) {
        this.snapshot = Object.freeze(tools);
      }
      this.expires = this.dirty ? 0 : Date.now() + (page.ttlMs ?? Infinity);
      return this.snapshot;
    } catch (error) {
      if (epoch === this.epoch && this.cache && this.snapshot) return this.snapshot;
      throw error;
    }
  }
}
