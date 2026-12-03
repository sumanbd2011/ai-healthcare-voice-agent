/**
 * A store whose entries expire (tickets, idempotency keys). Expired entries are already
 * ignored by reads; this only reclaims their space. Deleting in small batches keeps each
 * statement short, so SQL Server never holds many locks or escalates to a table lock.
 */
export interface ExpiringStore {
  /** Deletes at most `limit` expired entries and returns how many were deleted. */
  deleteExpired(limit: number): Promise<number>;
}
