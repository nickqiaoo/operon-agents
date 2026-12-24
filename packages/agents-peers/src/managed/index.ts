import type { ExtensionHostContext, TranscriptPageOptions } from "operon-agents/advanced";
import type { SessionService } from "operon-managed-agents/server";
import type { CreateMember, PeerDelivery, PeerRuntime, PeerStatus } from "../types.ts";

export { pgStore, peersDDL } from "./store.ts";

export type ManagedTeammate = {
  agent: string;
  environment_id: string;
  description?: string;
};

class ManagedRuntime implements PeerRuntime<ManagedTeammate> {
  private readonly service: SessionService;
  private host!: ExtensionHostContext;
  private readonly scoped: boolean;

  constructor(service: SessionService, scoped = false) {
    this.service = service;
    this.scoped = scoped;
  }

  attach(host: ExtensionHostContext) {
    this.host = host;
  }

  asUser(userId: string): ManagedRuntime {
    const view = new ManagedRuntime(this.service.asUser(userId), true);
    view.attach(this.host);
    return view;
  }

  private get sessions(): SessionService {
    if (!this.scoped) throw new Error("Peers requires a user scope");
    return this.service;
  }

  async root(id: string): Promise<string | undefined> {
    try { return (await this.sessions.retrieve(id)).status === "terminated" ? undefined : id; }
    catch (error) {
      if (error instanceof Error && error.name === "ManagedSessionNotFoundError") return this.sessions.taskRoot(id);
      throw error;
    }
  }

  withIdleSession<R>(sessionId: string, action: () => Promise<R>): Promise<R> {
    return this.sessions.withIdleSession(sessionId, action);
  }

  async createMember({ member, options }: CreateMember<ManagedTeammate>): Promise<string> {
    // The key also closes the gap between creating an empty session and binding
    // it to its reservation. No metadata-based orphan deletion is needed.
    const session = await this.sessions.create({
      agent: options.agent, environment_id: options.environment_id, title: member.name,
    }, { operationId: "peer:" + member.id });
    return session.id;
  }

  async status(ids: string[]): Promise<Map<string, PeerStatus>> {
    const result = new Map<string, PeerStatus>();
    await Promise.all(ids.map(async id => {
      const status = (await this.sessions.retrieve(id)).status;
      result.set(id, status === "idle" ? "idle" : status === "terminated" ? "error" : "running");
    }));
    return result;
  }

  deliver(message: PeerDelivery) {
    const { to, from, text, mode, replyTo, operationId, capacity } = message;
    return this.sessions.deliverExternal(to.sessionId, {
      type: "external.message", source: "peer", actor: from, text, mode, replyTo, event_id: operationId,
    }, { capacity });
  }

  async history(id: string, options?: TranscriptPageOptions) {
    await this.sessions.retrieve(id);
    try { return await this.host.readSessionMessages(id, options); }
    catch (error) {
      // An idle root only gets a runtime transcript at first claim.
      if (error instanceof Error && error.name === "SessionRepositoryNotFoundError") return { items: [] };
      throw error;
    }
  }
}

export function managedRuntime(service: SessionService): PeerRuntime<ManagedTeammate> {
  return new ManagedRuntime(service);
}
