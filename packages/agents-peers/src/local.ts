import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { AgentEvent, TranscriptPageOptions } from "operon-agents-core";
import type { ExtensionHostContext, HarnessSessionHandle } from "operon-agents/advanced";
import type { CreateMember, Endpoint, PeerDelivery, PeerMessage, PeerRuntime, PeerStatus, PeerStore, TeammateIdentity, TeammateSessionOptions } from "./types.ts";
import { JsonBook } from "./file-store.ts";

class LocalRuntime implements PeerRuntime {
  private host!: ExtensionHostContext;
  private mailbox!: JsonBook<PeerMessage[]>;
  private readonly queued = new Set<string>();
  private readonly opening = new AsyncLocalStorage<TeammateIdentity>();

  attach(host: ExtensionHostContext, store: PeerStore): void {
    this.host = host;
    this.mailbox = new JsonBook(store.directory, "mailbox.json");
  }

  async root(id: string): Promise<string | undefined> {
    return await this.host.sessionState(id) ? id : undefined;
  }

  // Local create opens the session before returning its ID. Only the opening
  // listener needs this provisional identity. No authority is read from config.
  creating(): TeammateIdentity | undefined {
    return this.opening.getStore();
  }

  async createMember({ member, team, options, protocol }: CreateMember<TeammateSessionOptions>): Promise<string> {
    const { config = {}, title, typeTitle, instructions, workDir } = options;
    const { name, type } = member;
    const creatorSessionId = team.leader!.sessionId;
    const prompt = [config.agent ? undefined : protocol, config.appendSystemPrompt, instructions]
      .map(part => part?.trim()).filter(Boolean).join("\n\n");
    const identity = { name, type, team: team.id, creatorSessionId, agentId: `${team.id}/${name}` };
    const created = await this.opening.run(identity, () => this.host.createSession({
      title: title ?? `${name} · ${typeTitle ?? type}`, workDir, from: creatorSessionId, inherit: ["model"],
      config: { ...config, ...(prompt && { appendSystemPrompt: prompt }) },
    }));
    return created.id;
  }

  async status(ids: string[]): Promise<Map<string, PeerStatus>> {
    const statuses = new Map<string, PeerStatus>();
    for (const id of ids) {
      const state = await this.host.sessionState(id);
      statuses.set(id, !state?.loaded || state.state === "closed" ? "parked" : state.state);
    }
    return statuses;
  }

  history(id: string, options?: TranscriptPageOptions) {
    return this.host.readSessionMessages(id, options);
  }

  async inbox(to: Endpoint): Promise<PeerMessage[]> {
    const queue = (await this.mailbox.read())[to.sessionId] ?? [];
    return queue.filter(m => m.address === to.address);
  }

  async deliver({ to, text, from, mode, replyTo, capacity }: PeerDelivery): Promise<string> {
    const { sessionId, address } = to;
    const session = await this.host.resumeSession(sessionId).catch(error => {
      throw new Error(`unreachable: ${error instanceof Error ? error.message : String(error)}`);
    });
    if (address !== "main" && session.status?.state !== "running") throw new Error("unreachable: subagent finished");
    const message: PeerMessage = {
      sessionId, address, to: sessionId, messageId: randomUUID(), from, mode, content: text, replyTo, queuedAt: Date.now(),
    };
    await this.mailbox.change(box => {
      const queue = box[sessionId] ??= [];
      if (queue.length >= capacity) throw new Error("mailbox_full");
      queue.push(message);
    });
    try { this.post(session, message); }
    catch (error) {
      await this.remove(sessionId, message.messageId);
      throw error;
    }
    return message.messageId;
  }

  private post(session: HarnessSessionHandle, message: PeerMessage): void {
    if (session.status?.state === "interrupted") return;
    session.steerTo(message.address, message.content, {
      kind: "external", source: "peer", actor: message.from, replyTo: message.replyTo,
      channel: message.mode === "steer" ? "steering" : "follow_up",
    }, { id: message.messageId });
    this.queued.add(message.messageId);
  }

  private async remove(id: string, messageId: string): Promise<void> {
    await this.mailbox.change(box => {
      const next = box[id]?.filter(m => m.messageId !== messageId);
      if (next?.length) box[id] = next;
      else delete box[id];
    });
    this.queued.delete(messageId);
  }

  async observe(id: string, event: AgentEvent): Promise<void> {
    if (event.type === "message.appended" && event.origin?.kind === "external" && event.origin.source === "peer" && event.origin.steerId) {
      await this.remove(id, event.origin.steerId);
    } else if (event.type === "turn.ended" && event.address === "main") {
      // An approval may have kept a message in the mailbox.
      const queue = (await this.mailbox.read())[id];
      if (queue) await this.replay(id, queue);
    }
  }

  private async replay(id: string, queue: PeerMessage[]) {
    if (queue.every(m => this.queued.has(m.messageId))) return;
    const session = await this.host.resumeSession(id);
    for (const message of queue) {
      if (this.queued.has(message.messageId)) continue;
      try { this.post(session, message); }
      catch (error) {
        if (message.address === "main" || !(error instanceof Error) || error.name !== "SteerTargetNotFoundError") throw error;
        await this.remove(id, message.messageId);
        this.host.warn(`Discarded peer message ${message.messageId}: ${error.message}`);
      }
    }
  }

  async reconcile(): Promise<void> {
    const mail = await this.mailbox.change(box => {
      for (const [id, queue] of Object.entries(box)) {
        const current = queue.filter(m => m.sessionId === id && m.address && m.mode);
        if (current.length) box[id] = current;
        else delete box[id];
      }
      return box;
    });
    for (const [id, queue] of Object.entries(mail)) {
      try { await this.replay(id, queue); }
      catch (error) { this.host.warn(`Cannot restore peer session ${id}: ${error}`); }
    }
  }
}

export function localRuntime(): PeerRuntime {
  return new LocalRuntime();
}
