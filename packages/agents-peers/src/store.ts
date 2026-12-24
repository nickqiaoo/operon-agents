import { randomUUID } from "node:crypto";
import type { Usage } from "operon-agents-core";
import type { AgentRef, NewMember, PeerLimits, PeerMember, PeerSend, PeerStore, PeerTeam } from "./types.ts";
import type { PeerBudget, PeerCounters, PeerFleetStats } from "./stats.ts";
import { accumulate, budgetExceeded, emptyCounters } from "./stats.ts";

type Turn = { id: string; count: number };
export type TeamRecord = PeerTeam & {
  usage: Record<string, PeerCounters>;
  turns: Record<string, Turn>;
  consecutive: number;
  members: PeerMember[];
};

export function freshTeam(team: PeerTeam): TeamRecord {
  return { ...team, members: [], usage: {}, turns: {}, consecutive: 0 };
}

function stats(team: TeamRecord): PeerFleetStats {
  const agents = Object.entries(team.usage).map(([agentId, counters]) => ({ agentId, ...counters }));
  return { agents, totals: agents.reduce(accumulate, emptyCounters()) };
}

function add(team: TeamRecord, id: string, delta: Partial<PeerCounters>): void {
  team.usage[id] = accumulate(team.usage[id] ?? emptyCounters(), delta);
}

function charge(team: TeamRecord, from: string, to: string, send: Pick<PeerSend, "turnId" | "wake" | "limits" | "budget">) {
  const exceeded = budgetExceeded(stats(team), send.budget);
  if (exceeded) throw new Error(`quota_exceeded: ${exceeded}`);
  if (team.consecutive >= (send.limits?.maxConsecutive ?? 50)) {
    throw new Error("quota_exceeded: wait for a user message in this team");
  }
  const previous = team.turns[from];
  const count = previous?.id === send.turnId ? previous.count : 0;
  if (count >= (send.limits?.maxOutboundPerTurn ?? Infinity)) {
    throw new Error("quota_exceeded: outbound limit for this turn reached");
  }
  team.turns[from] = { id: send.turnId, count: count + 1 };
  team.consecutive++;
  add(team, from, { messagesSent: 1 });
  add(team, to, { messagesReceived: 1, wakes: Number(send.wake) });
}

function memberById(team: TeamRecord, id: string): PeerMember {
  const member = team.members.find(m => m.id === id);
  if (!member) throw new Error("Member removed");
  return member;
}

function active(team: TeamRecord, ref: AgentRef): boolean {
  if (ref.memberId) return team.members.some(m => m.id === ref.memberId && m.sessionId === ref.sessionId);
  return team.leader?.agentId === ref.agentId && team.leader.sessionId === ref.sessionId;
}

export abstract class TeamStore implements PeerStore {
  // One transaction owns a team's roster and its counters. The backend also enforces
  // the cross-team uniqueness of a member session when committing the changes.
  protected abstract read(teamId?: string): Promise<TeamRecord[]>;
  protected abstract change<T>(teamId: string, apply: (record: TeamRecord) => T, create?: PeerTeam): Promise<T>;
  abstract disband(teamId: string): Promise<PeerMember[]>;

  async createTeam(team: PeerTeam): Promise<PeerTeam> {
    return this.change(team.id, ({ id, name, leader }) => ({ id, name, leader }), team);
  }

  async teams(): Promise<PeerTeam[]> {
    return (await this.read()).map(({ id, name, leader }) => ({ id, name, leader }));
  }

  async membersOf(teamId: string): Promise<PeerMember[]> {
    return (await this.read(teamId))[0]?.members ?? [];
  }

  async memberBySession(sessionId: string): Promise<PeerMember | undefined> {
    return (await this.read()).flatMap(team => team.members).find(m => m.sessionId === sessionId);
  }

  reserveMember({ turnId, ...input }: NewMember, limits?: PeerLimits, budget?: PeerBudget): Promise<PeerMember> {
    return this.change(input.teamId, team => {
      const previous = team.members.find(m => m.operationId === input.operationId);
      if (previous) return previous;
      if (team.members.some(m => m.name === input.name)) throw new Error(`The name "${input.name}" is already taken`);
      if (input.sessionId && team.leader || !input.sessionId && !team.leader) throw new Error("Invalid team role");
      if (team.leader) {
        charge(team, team.leader.agentId, `${team.id}/${input.name}`, { turnId: turnId!, wake: true, limits, budget });
      }
      const member = { ...input, id: randomUUID() };
      team.members.push(member);
      return member;
    });
  }

  bindMember(teamId: string, id: string, sessionId: string): Promise<string> {
    return this.change(teamId, team => memberById(team, id).sessionId ??= sessionId);
  }

  markStarted(teamId: string, id: string, messageId: string): Promise<void> {
    return this.change(teamId, team => { memberById(team, id).messageId ??= messageId; });
  }

  async unfinishedMembers(): Promise<PeerMember[]> {
    return (await this.read()).flatMap(team => team.members.filter(m => m.prompt !== undefined && !m.messageId));
  }

  removeMember(teamId: string, memberId: string): Promise<void> {
    return this.change(teamId, team => { team.members = team.members.filter(m => m.id !== memberId); });
  }

  admitSend(send: PeerSend): Promise<void> {
    return this.change(send.teamId, team => {
      if (!active(team, send.from) || !active(team, send.to)) throw new Error("not_visible: team membership changed");
      charge(team, send.from.agentId, send.to.agentId, send);
    });
  }

  noteUserInput(teamId: string): Promise<void> {
    return this.change(teamId, team => { team.consecutive = 0; });
  }

  addCost(teamId: string, agentId: string, usage: Usage): Promise<void> {
    return this.change(teamId, team => add(team, agentId, {
      totalTokens: usage.totalTokens ?? usage.input + usage.output, inputTokens: usage.input,
      outputTokens: usage.output, cost: usage.cost?.total ?? 0,
    }));
  }

  async stats(teamId: string): Promise<PeerFleetStats> {
    const team = (await this.read(teamId))[0];
    if (!team) throw new Error("Unknown team");
    return stats(team);
  }
}
