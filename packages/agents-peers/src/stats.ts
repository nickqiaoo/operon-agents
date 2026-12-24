export interface PeerCounters {
  readonly messagesSent: number;
  readonly messagesReceived: number;
  /** Send attempts to idle or parked recipients. */
  readonly wakes: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cost: number;
}

export interface PeerAgentStats extends PeerCounters {
  readonly agentId: string;
}

export interface PeerFleetStats {
  readonly agents: readonly PeerAgentStats[];
  readonly totals: PeerCounters;
}

/** Spend ceiling for one team. Reaching it stops PEER traffic — it cannot and does not
 *  stop an agent already running from finishing its own work. */
export interface PeerBudget {
  /** Spend in the model catalog's currency. There is deliberately no token ceiling: a raw total
   *  adds cache reads, fresh input and output — prices an order of magnitude apart — so no number
   *  a person picks for it means an amount of money. A model with no known price (any custom
   *  endpoint) reports zero cost and is not bounded by this; `maxWakes` is what stops a runaway
   *  team there. */
  readonly maxTotalCost?: number;
  /** Send attempts that may wake an idle or parked recipient. */
  readonly maxWakes?: number;
}

export function emptyCounters(): PeerCounters {
  return { messagesSent: 0, messagesReceived: 0, wakes: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0 };
}

export function accumulate(base: PeerCounters, delta: Partial<PeerCounters>): PeerCounters {
  return {
    messagesSent: base.messagesSent + (delta.messagesSent ?? 0),
    messagesReceived: base.messagesReceived + (delta.messagesReceived ?? 0),
    wakes: base.wakes + (delta.wakes ?? 0),
    inputTokens: base.inputTokens + (delta.inputTokens ?? 0),
    outputTokens: base.outputTokens + (delta.outputTokens ?? 0),
    totalTokens: base.totalTokens + (delta.totalTokens ?? 0),
    cost: base.cost + (delta.cost ?? 0),
  };
}

/** The budget line this snapshot has crossed, if any. */
export function budgetExceeded(stats: PeerFleetStats, budget: PeerBudget | undefined): string | undefined {
  if (budget === undefined) return undefined;
  const { totals } = stats;
  if (budget.maxTotalCost !== undefined && totals.cost >= budget.maxTotalCost) {
    return `team cost budget reached (${totals.cost.toFixed(4)}/${budget.maxTotalCost})`;
  }
  if (budget.maxWakes !== undefined && totals.wakes >= budget.maxWakes) {
    return `team wake budget reached (${totals.wakes}/${budget.maxWakes})`;
  }
  return undefined;
}
