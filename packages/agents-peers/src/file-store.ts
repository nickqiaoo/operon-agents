import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PeerMember, PeerStore, PeerTeam } from "./types.ts";
import type { TeamRecord } from "./store.ts";
import { freshTeam, TeamStore } from "./store.ts";

export class JsonBook<T> {
  private chain: Promise<unknown> = Promise.resolve();
  private book?: Record<string, T>;
  private readonly path?: string;

  constructor(directory: string | undefined, file: string) {
    this.path = directory && join(directory, file);
  }

  async read(): Promise<Record<string, T>> {
    await this.chain;
    return structuredClone(await this.load());
  }

  change<R>(apply: (value: Record<string, T>) => R): Promise<R> {
    const result = this.chain.then(async () => {
      const next = structuredClone(await this.load());
      const value = apply(next);
      if (this.path) {
        await mkdir(dirname(this.path), { recursive: true });
        const temp = this.path + ".tmp";
        await writeFile(temp, JSON.stringify(next, null, 2));
        await rename(temp, this.path);
      }
      this.book = next;
      return structuredClone(value);
    });
    this.chain = result.catch(() => undefined);
    return result;
  }

  private async load(): Promise<Record<string, T>> {
    if (this.book) return this.book;
    if (!this.path) return {};
    try { return this.book ??= JSON.parse(await readFile(this.path, "utf8")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return {};
    }
  }
}

// Preserve existing team cards. A team without any bound
// members still needs a durable home for its reservation and counters.
type Card = {
  type: string;
  name?: string;
  description?: string;
  labels?: string[];
  sessionId?: string;
  member?: PeerMember;
  team?: Omit<TeamRecord, "members">;
};

function unpack(cards: Record<string, Card>): Map<string, TeamRecord> {
  const teams = new Map<string, TeamRecord>();
  for (const card of Object.values(cards)) {
    if (card.team) teams.set(card.team.id, { ...card.team, members: [] });
  }
  for (const [id, card] of Object.entries(cards)) {
    for (const label of card.labels ?? []) {
      const team = teams.get(label) ?? freshTeam({ id: label, name: label.split(":").at(-1)! });
      const sessionId = card.sessionId ?? id;
      if (card.name) {
        team.members.push(card.member ?? {
          id, teamId: label, operationId: id, name: card.name, type: card.type,
          sessionId, description: card.description,
        });
      } else {
        team.leader ??= { agentId: id, address: "main", sessionId, type: card.type, description: card.description };
      }
      teams.set(label, team);
    }
  }
  return teams;
}

function pack(cards: Record<string, Card>, teams: Map<string, TeamRecord>) {
  for (const key of Object.keys(cards)) delete cards[key];
  for (const { members, ...team } of teams.values()) {
    cards[`@team/${team.id}`] = { type: "team", team };
    if (team.leader) {
      const { agentId, description, type, sessionId } = team.leader;
      const card = cards[agentId] ??= { description, type, sessionId, labels: [] };
      card.labels!.push(team.id);
    }
    for (const member of members) {
      const { name, sessionId, type, description } = member;
      cards[`${team.id}/${name}`] = { name, sessionId, type, description, labels: [team.id], member };
    }
  }
}

class LocalStore extends TeamStore {
  readonly directory?: string;
  private readonly cards: JsonBook<Card>;

  constructor(directory?: string) {
    super();
    this.directory = directory;
    this.cards = new JsonBook(directory, "cards.json");
  }

  protected async read(teamId?: string): Promise<TeamRecord[]> {
    return [...unpack(await this.cards.read()).values()].filter(team => !teamId || team.id === teamId);
  }

  protected change<T>(teamId: string, apply: (team: TeamRecord) => T, create?: PeerTeam): Promise<T> {
    return this.cards.change(cards => {
      const teams = unpack(cards);
      const team = teams.get(teamId) ?? (create && freshTeam(create));
      if (!team) throw new Error("Unknown or disbanded team");
      const value = apply(team);
      teams.set(teamId, team);
      const seen = new Set([...teams.values()].flatMap(t => t.leader ? [t.leader.sessionId] : []));
      for (const t of teams.values()) {
        for (const m of t.members) {
          if (!m.sessionId) continue;
          if (seen.has(m.sessionId)) throw new Error("Session already belongs to a team");
          seen.add(m.sessionId);
        }
      }
      pack(cards, teams);
      return value;
    });
  }

  disband(teamId: string): Promise<PeerMember[]> {
    return this.cards.change(cards => {
      const teams = unpack(cards);
      const members = teams.get(teamId)?.members ?? [];
      teams.delete(teamId);
      pack(cards, teams);
      return members;
    });
  }
}

export function fileStore(directory: string): PeerStore {
  return new LocalStore(directory);
}

export function memoryStore(): PeerStore {
  return new LocalStore();
}
