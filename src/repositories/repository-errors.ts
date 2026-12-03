/**
 * Errors every repository implementation (in-memory, SQL Server, ...) throws in the same
 * situations, so services can react to them without knowing which database is behind them.
 * Messages never contain the conflicting VALUE (it may be personal data), only the field.
 */

/** A unique rule was violated, e.g. two doctors with the same email. */
export class DuplicateKeyError extends Error {
  override readonly name = "DuplicateKeyError";
  /** The entity field (camelCase) whose value already exists. */
  readonly field: string;

  constructor(field: string) {
    super(`Duplicate value for unique field "${field}"`);
    this.field = field;
  }
}

/**
 * Optimistic concurrency: the record exists, but its version is not one the caller
 * expected, so someone else changed it in the meantime. Nothing was written.
 */
export class VersionMismatchError extends Error {
  override readonly name = "VersionMismatchError";

  constructor() {
    super("The record was changed by someone else (version mismatch)");
  }
}
