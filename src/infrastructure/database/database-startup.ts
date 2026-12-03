import { delay } from "../../utils/async.js";
import { DatabaseConnectionError, describeDatabaseError, type DatabaseFailure } from "./database-errors.js";

/** Startup defaults: up to 5 tries, waiting 0.5 s, 1 s, 2 s, 4 s between them. */
export const DATABASE_STARTUP_RETRY = Object.freeze({ maxAttempts: 5, initialDelayMs: 500, maxDelayMs: 8_000 });

export interface RetryAttempt {
  /** The attempt that just failed (1-based). */
  attempt: number;
  /** How long we wait before the next attempt. */
  delayMs: number;
  failure: DatabaseFailure;
}

export interface WaitForDatabaseOptions {
  /** One connectivity probe, e.g. `() => pingDatabase(db)`. */
  ping: () => Promise<void>;
  maxAttempts?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  /** Turns a raw error into a classified, secret-free failure. */
  describe?: (error: unknown) => DatabaseFailure;
  /** Called before each wait, e.g. to log "retrying in 1000 ms". */
  onRetry?: (attempt: RetryAttempt) => void;
}

/**
 * Waits until the database answers, with exponential backoff (delay doubles each time,
 * capped at `maxDelayMs`). Only transient failures are retried: a wrong password or a
 * missing database fails immediately, because waiting cannot fix it (and repeated bad
 * logins can lock the account).
 *
 * Resolves with the number of attempts used; rejects with DatabaseConnectionError.
 */
export async function waitForDatabase({
  ping,
  maxAttempts = DATABASE_STARTUP_RETRY.maxAttempts,
  initialDelayMs = DATABASE_STARTUP_RETRY.initialDelayMs,
  maxDelayMs = DATABASE_STARTUP_RETRY.maxDelayMs,
  describe = (error) => describeDatabaseError(error),
  onRetry,
}: WaitForDatabaseOptions): Promise<number> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await ping();
      return attempt;
    } catch (error) {
      const failure = describe(error);
      if (!failure.transient || attempt >= maxAttempts) {
        throw new DatabaseConnectionError(failure, attempt);
      }
      const delayMs = Math.min(initialDelayMs * 2 ** (attempt - 1), maxDelayMs);
      onRetry?.({ attempt, delayMs, failure });
      await delay(delayMs);
    }
  }
}
