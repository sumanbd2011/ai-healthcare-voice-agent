import type { ExpiringStore } from "./maintenance.interface.js";

export const IDEMPOTENCY_STATES = ["in-progress", "completed"] as const;
export type IdempotencyState = (typeof IDEMPOTENCY_STATES)[number];

export interface IdempotencyRecord {
  key: string;
  state: IdempotencyState;
  firstSeenAt: number;
  completedAt?: number;
  /** Short, non-sensitive description of how the first attempt ended (e.g. "processed", "ignored"). */
  outcome?: string;
}

export type IdempotencyClaim = { acquired: true } | { acquired: false; record: IdempotencyRecord };

/**
 * Remembers which operations (e.g. webhook event IDs) were already handled, so a
 * retried or duplicated delivery is not processed twice.
 *
 * `begin` MUST be atomic: if two deliveries of the same event arrive at once, only
 * one may acquire the key. In memory that's guaranteed by the single thread; in SQL Server
 * by the PRIMARY KEY of dbo.IdempotencyKeys (Redis would use `SET key value NX PX ttl`).
 * Records expire `ttlMs` after `begin`; an expired key can be claimed again.
 */
export interface IdempotencyStore extends ExpiringStore {
  /** Claims `key`. `acquired: false` means another attempt already claimed or finished it. */
  begin(key: string): Promise<IdempotencyClaim>;
  /** Marks the key as done; later attempts are reported as duplicates. */
  complete(key: string, outcome: string): Promise<void>;
  /** Processing failed: forget the key so a retry can process the event again. */
  release(key: string): Promise<void>;
}
