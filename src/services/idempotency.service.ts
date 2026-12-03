import type {
  IdempotencyClaim,
  IdempotencyRecord,
  IdempotencyStore,
} from "../interfaces/idempotency.interface.js";

export interface InMemoryIdempotencyStoreOptions {
  /** How long a completed key is remembered. Should exceed the sender's retry window. */
  ttlMs?: number;
  /** Upper bound on remembered keys; the oldest are evicted first. */
  maxEntries?: number;
  now?: () => number;
}

/** Twilio and most providers retry for well under 24 h. */
export const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Single-instance idempotency store. Entries expire after `ttlMs`.
 * Lost on restart, and not shared between instances: DATA_PROVIDER=sqlserver uses
 * SqlServerIdempotencyStore (idempotency.sqlserver.store.ts) instead.
 */
export class InMemoryIdempotencyStore implements IdempotencyStore {
  // Map preserves insertion order, which makes "evict the oldest" cheap.
  private readonly records = new Map<string, IdempotencyRecord>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor({ ttlMs = DEFAULT_IDEMPOTENCY_TTL_MS, maxEntries = 10_000, now = Date.now }: InMemoryIdempotencyStoreOptions = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
  }

  async begin(key: string): Promise<IdempotencyClaim> {
    // No `await` before the check-and-set below, so it cannot interleave with another
    // request: this is what makes the claim atomic within one Node.js process.
    const existing = this.records.get(key);
    if (existing !== undefined && !this.isExpired(existing)) {
      return { acquired: false, record: { ...existing } };
    }

    this.records.delete(key);
    this.records.set(key, { key, state: "in-progress", firstSeenAt: this.now() });
    this.evictIfFull();
    return { acquired: true };
  }

  async complete(key: string, outcome: string): Promise<void> {
    const record = this.records.get(key);
    if (record !== undefined) {
      record.state = "completed";
      record.completedAt = this.now();
      record.outcome = outcome;
    }
  }

  async release(key: string): Promise<void> {
    this.records.delete(key);
  }

  async deleteExpired(limit: number): Promise<number> {
    let deleted = 0;
    for (const [key, record] of this.records) {
      if (deleted >= limit) break;
      if (this.isExpired(record)) {
        this.records.delete(key);
        deleted += 1;
      }
    }
    return deleted;
  }

  get size(): number {
    return this.records.size;
  }

  private isExpired(record: IdempotencyRecord): boolean {
    return this.now() - record.firstSeenAt > this.ttlMs;
  }

  private evictIfFull(): void {
    while (this.records.size > this.maxEntries) {
      const oldestKey = this.records.keys().next().value;
      if (oldestKey === undefined) return;
      this.records.delete(oldestKey);
    }
  }
}
