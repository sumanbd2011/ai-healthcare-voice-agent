/** Small, dependency-free helpers shared by the SQL Server repositories. */

/**
 * Makes user text match LITERALLY inside a LIKE pattern. In T-SQL `%` (any text), `_` (one
 * character) and `[` (character class) are wildcards; wrapping each in brackets turns it back
 * into a plain character: "50%" → "50[%]". The result is still sent as a parameter.
 */
export function escapeLikePattern(text: string): string {
  return text.replace(/[[%_]/g, "[$&]");
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Any 8-4-4-4-12 hex GUID (SQL Server's NEWSEQUENTIALID values are not RFC version-4/7 UUIDs). */
export function isGuid(value: string): boolean {
  return GUID.test(value);
}

const ROW_VERSION_HEX = /^[0-9a-f]{16}$/i;

/** ROWVERSION (8 bytes) → the entity's version token: 16 uppercase hex characters. */
export function fromRowVersion(value: Buffer): string {
  return value.toString("hex").toUpperCase();
}

/** Version tokens → ROWVERSION parameters. Tokens that aren't 16 hex characters can never match, so they are dropped. */
export function toRowVersions(versions: readonly string[]): Buffer[] {
  return versions.filter((version) => ROW_VERSION_HEX.test(version)).map((version) => Buffer.from(version, "hex"));
}

/**
 * Validates a row limit for `TOP (n)`. Kysely writes the number INTO the SQL text (it is not a
 * parameter), so it must be a plain positive integer, never anything derived from user input.
 */
export function topLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer");
  return limit;
}
