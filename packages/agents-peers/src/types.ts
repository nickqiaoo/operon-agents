import type { SessionConfig, TranscriptPage, TranscriptPageOptions } from "operon-agents";
import type { AgentEvent, Usage } from "operon-agents-core";
import type { ExtensionHostContext } from "operon-agents/advanced";
import type { PeerBudget, PeerFleetStats } from "./stats.ts";

export type PeerMode = "steer" | "follow_up";
export type PeerStatus = "running" | "idle" | "parked" | "interrupted" | "error";
export type PeerLimits = {
  readonly mailboxCapacity?: number;
  readonly maxOutboundPerTurn?: number;
  readonly maxConsecutive?: number;
};

export type Endpoint = { sessionId: string; address: string };
export type Leader = Endpoint & { agentId: string; type: string; description?: string };
export type PeerTeam = { id: string; name: string; leader?: Leader };
export type NewMember = {
  teamId: string;
  name: string;
  type: string;
  description?: string;
  sessionId?: string;
  operationId: string;
  prompt?: string;
  turnId?: string;
};
export type PeerMember = Omit<NewMember, "turnId"> & { id: string; messageId?: string };
export type TeammateIdentity = {
  agentId: string;
  team: string;
  name: string;
  type: string;
  creatorSessionId?: string;
};
export type AgentRef = Endpoint & {
  agentId: string;
  memberId?: string;
  name?: string;
  type: string;
  description?: string;
  kind: "session" | "subagent";
  labels: string[];
  status: PeerStatus;
};

export type PeerDelivery = {
  operationId: string;
  to: Endpoint;
  from: string;
  text: string;
  mode: PeerMode;
  replyTo?: string;
  capacity: number;
};
export type PeerMessage = {
  messageId: string;
  from: string;
  to: string;
  content: string;
  queuedAt: number;
  replyTo?: string;
  mode: PeerMode;
  sessionId: string;
  address: string;
};
export type PeerSend = {
  teamId: string;
  from: AgentRef;
  to: AgentRef;
  turnId: string;
  wake: boolean;
  budget?: PeerBudget;
  limits?: PeerLimits;
};
export type PeerReceipt =
  | { status: "delivered"; to: string; messageId: string }
  | { status: "failed"; to: string; reason: string; detail: string };

export type TeammateSessionOptions = {
  title?: string;
  typeTitle?: string;
  description?: string;
  instructions?: string;
  workDir?: string;
  config?: SessionConfig;
};
export type TeammateSpawnRequest = {
  type: string;
  name: string;
  team: string;
  creatorId: string;
  creatorSessionId: string;
};
export type CreateMember<T> = {
  member: PeerMember;
  team: PeerTeam;
  options: T;
  protocol?: string;
};

export interface PeerRuntime<T extends { description?: string } = TeammateSessionOptions> {
  attach(host: ExtensionHostContext, store: PeerStore): void;
  asUser?(userId: string): PeerRuntime<T>;
  root(sessionId: string): Promise<string | undefined>;
  withIdleSession?<R>(sessionId: string, action: () => Promise<R>): Promise<R>;
  createMember(request: CreateMember<T>): Promise<string>;
  deliver(message: PeerDelivery): Promise<string>;
  status(sessionIds: string[]): Promise<ReadonlyMap<string, PeerStatus>>;
  history(sessionId: string, options?: TranscriptPageOptions): Promise<TranscriptPage>;
  inbox?(endpoint: Endpoint): Promise<PeerMessage[]>;
  observe?(sessionId: string, event: AgentEvent): Promise<void>;
  creating?(): TeammateIdentity | undefined;
  reconcile?(): Promise<void>;
}

export interface PeerStore {
  asUser?(userId: string): PeerStore;
  readonly directory?: string;
  createTeam(team: PeerTeam): Promise<PeerTeam>;
  teams(): Promise<PeerTeam[]>;
  membersOf(teamId: string): Promise<PeerMember[]>;
  memberBySession(sessionId: string): Promise<PeerMember | undefined>;
  reserveMember(input: NewMember, limits?: PeerLimits, budget?: PeerBudget): Promise<PeerMember>;
  bindMember(teamId: string, memberId: string, sessionId: string): Promise<string>;
  markStarted(teamId: string, memberId: string, messageId: string): Promise<void>;
  unfinishedMembers(): Promise<PeerMember[]>;
  removeMember(teamId: string, memberId: string): Promise<void>;
  disband(teamId: string): Promise<PeerMember[]>;
  admitSend(send: PeerSend): Promise<void>;
  addCost(teamId: string, agentId: string, usage: Usage): Promise<void>;
  noteUserInput(teamId: string): Promise<void>;
  stats(teamId: string): Promise<PeerFleetStats>;
}

export type PeerOptions<T extends { description?: string } = TeammateSessionOptions> = {
  runtime: PeerRuntime<T>;
  store: PeerStore;
  teammates?: Record<string, T | ((request: TeammateSpawnRequest) => T | Promise<T>)>;
  team?: { type?: string; description?: string };
  limits?: PeerLimits;
  budget?: PeerBudget;
  memberInstructions?: string | false;
};
