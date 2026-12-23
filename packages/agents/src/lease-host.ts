import type { SessionLease } from "operon-agents-core";
import type { CreateSessionOptions } from "./harness-options.ts";
import type { HarnessSession } from "./harness-session.ts";

/** What a worker that owns sessions by lease needs of a harness, beyond the public surface. */
export interface LeaseHost<TContext = unknown> {
  /**
   * Exclusive open: never reuses a live instance across leases. The first claim may initialize
   * storage; later claims with a persisted checkpoint must require a restore.
   */
  open(lease: SessionLease, options: Omit<CreateSessionOptions<TContext>, "id"> & { createIfMissing?: boolean }):
    Promise<{ session: HarnessSession<TContext>; restored: boolean }>;
  /** Which session-facing parts `infrastructure` built for the whole process — what tenants must
   *  not share. Sharing the repository, logger or model runtime is the point, so they are not listed. */
  sharedParts(): Promise<readonly ("mcpServers" | "oauthService" | "skillRegistry")[]>;
  /** The harness's own environment has no filesystem, so a session without one cannot reach the host's. */
  readonly fileless: boolean;
  /** Whether another process can safely resume a leased session. */
  distributed(): Promise<boolean>;
}

/** @internal Where a harness keeps its {@link LeaseHost}. */
export const LEASE_HOST: unique symbol = Symbol("operon-agents.lease-host");

/** The leasing face of a harness, for a worker that schedules its sessions. */
export function leaseHost<TContext>(harness: { readonly [LEASE_HOST]: LeaseHost<TContext> }): LeaseHost<TContext> {
  return harness[LEASE_HOST];
}
