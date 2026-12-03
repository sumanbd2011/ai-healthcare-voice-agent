import type { Kysely, Selectable } from "kysely";

import { runQuery } from "../infrastructure/database/database-errors.js";
import type { Database, IdempotencyKeysTable } from "../infrastructure/database/database.types.js";
import { topLimit } from "../infrastructure/database/query-helpers.js";
import {
  IDEMPOTENCY_STATES,
  type IdempotencyClaim,
  type IdempotencyRecord,
  type IdempotencyState,
  type IdempotencyStore,
} from "../interfaces/idempotency.interface.js";
import { DuplicateKeyError } from "../repositories/repository-errors.js";
import { DEFAULT_IDEMPOTENCY_TTL_MS } from "./idempotency.service.js";

/** Column sizes of dbo.IdempotencyKeys. */
const MAX_KEY_LENGTH = 200;
const MAX_OUTCOME_LENGTH = 50;
/** begin() retries only when another caller deletes the key between our INSERT and SELECT. */
const CLAIM_ATTEMPTS = 3;
const KEY_CONSTRAINT = { PK_IdempotencyKeys: "key" } as const;

function isState(value: string): value is IdempotencyState {
  return (IDEMPOTENCY_STATES as readonly string[]).includes(value);
}

function toRecord(row: Selectable<IdempotencyKeysTable>): IdempotencyRecord {
  if (!isState(row.State)) throw new Error("dbo.IdempotencyKeys contains an unknown state");
  return {
    key: row.IdempotencyKey,
    state: row.State,
    firstSeenAt: row.FirstSeenAt.getTime(),
    ...(row.CompletedAt === null ? {} : { completedAt: row.CompletedAt.getTime() }),
    ...(row.Outcome === null ? {} : { outcome: row.Outcome }),
  };
}

export interface SqlServerIdempotencyStoreOptions {
  /** How long a key is remembered after begin(). Should exceed the sender's retry window. */
  ttlMs?: number;
  /** Clock (ms). The same clock writes and checks ExpiresAt, so tests can move time. */
  now?: () => number;
}

/**
 * Idempotency keys in dbo.IdempotencyKeys, shared by every instance and kept across restarts.
 *
 * The claim is an INSERT guarded by the PRIMARY KEY: if two instances receive the same webhook
 * at the same moment, SQL Server lets exactly one INSERT succeed; the other gets error 2627
 * (→ DuplicateKeyError) and reads the winner's row instead. No read-then-write race exists.
 */
export class SqlServerIdempotencyStore implements IdempotencyStore {
  private readonly db: Kysely<Database>;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(db: Kysely<Database>, { ttlMs = DEFAULT_IDEMPOTENCY_TTL_MS, now = Date.now }: SqlServerIdempotencyStoreOptions = {}) {
    this.db = db;
    this.ttlMs = ttlMs;
    this.now = now;
  }

  async begin(key: string): Promise<IdempotencyClaim> {
    if (key.length === 0 || key.length > MAX_KEY_LENGTH) throw new RangeError(`idempotency key must be 1-${MAX_KEY_LENGTH} characters`);
    for (let attempt = 1; attempt <= CLAIM_ATTEMPTS; attempt += 1) {
      const now = this.now();
      if (await this.tryInsert(key, now)) return { acquired: true };

      const existing = await runQuery(() =>
        this.db.selectFrom("IdempotencyKeys").selectAll().where("IdempotencyKey", "=", key).executeTakeFirst(),
      );
      if (existing === undefined) continue; // released between our INSERT and SELECT: claim again
      if (existing.ExpiresAt.getTime() >= now) return { acquired: false, record: toRecord(existing) };

      // Expired but not cleaned up yet: remove it (only if it is STILL expired) and claim again.
      // If two callers do this at once, both deletes are harmless and the PK picks one winner.
      await runQuery(() =>
        this.db.deleteFrom("IdempotencyKeys").where("IdempotencyKey", "=", key).where("ExpiresAt", "<", new Date(now)).execute(),
      );
    }
    throw new Error("Could not claim the idempotency key: it kept changing between attempts");
  }

  async complete(key: string, outcome: string): Promise<void> {
    if (outcome.length > MAX_OUTCOME_LENGTH) throw new RangeError(`outcome must be at most ${MAX_OUTCOME_LENGTH} characters`);
    await runQuery(() =>
      this.db
        .updateTable("IdempotencyKeys")
        .set({ State: "completed", CompletedAt: new Date(this.now()), Outcome: outcome })
        .where("IdempotencyKey", "=", key)
        .execute(),
    );
  }

  async release(key: string): Promise<void> {
    await runQuery(() => this.db.deleteFrom("IdempotencyKeys").where("IdempotencyKey", "=", key).execute());
  }

  async deleteExpired(limit: number): Promise<number> {
    const top = topLimit(limit); // validated before the query, so a bad limit is a RangeError, not a database error
    const result = await runQuery(() =>
      this.db
        .deleteFrom("IdempotencyKeys")
        .top(top)
        .where("ExpiresAt", "<", new Date(this.now()))
        .executeTakeFirst(),
    );
    return Number(result.numDeletedRows);
  }

  /** true = this call claimed the key; false = the key already exists (PK violation). */
  private async tryInsert(key: string, now: number): Promise<boolean> {
    try {
      await runQuery(
        () =>
          this.db
            .insertInto("IdempotencyKeys")
            .values({
              IdempotencyKey: key,
              State: "in-progress",
              Outcome: null,
              FirstSeenAt: new Date(now),
              CompletedAt: null,
              ExpiresAt: new Date(now + this.ttlMs),
            })
            .execute(),
        KEY_CONSTRAINT,
      );
      return true;
    } catch (error) {
      if (error instanceof DuplicateKeyError) return false;
      throw error;
    }
  }
}
