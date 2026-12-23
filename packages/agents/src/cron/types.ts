export interface CronTask {
  readonly id: string;
  readonly sessionId?: string;
  readonly cron: string;
  readonly prompt: string;
  readonly createdAt: number;
  readonly recurring?: boolean;
  readonly lastFiredAt?: number;
  /** Persisted before enqueue. Removed only once the session journal confirms consumption. */
  readonly pending?: { readonly id: string; readonly through: number; readonly stale: boolean };
}
