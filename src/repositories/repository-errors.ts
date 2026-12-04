/**
 * Errors every repository implementation (in-memory, SQL Server, ...) throws in the same
 * situations, so services can react to them without knowing which database is behind them.
 * Messages never contain the conflicting VALUE (it may be personal data), only the field.
 */

/** Base class: `runQuery` lets these through unchanged (they are answers, not driver failures). */
export class RepositoryError extends Error {}

/** A unique rule was violated, e.g. two doctors with the same email. */
export class DuplicateKeyError extends RepositoryError {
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
export class VersionMismatchError extends RepositoryError {
  override readonly name = "VersionMismatchError";

  constructor() {
    super("The record was changed by someone else (version mismatch)");
  }
}

/** A time range overlaps an existing one (e.g. two time-off periods of one doctor). Nothing was written. */
export class RangeOverlapError extends RepositoryError {
  override readonly name = "RangeOverlapError";
  /** ID of an existing record that overlaps. */
  readonly conflictingId: string;

  constructor(conflictingId: string) {
    super("The time range overlaps an existing one");
    this.conflictingId = conflictingId;
  }
}

/** The record is not in a state that allows the change (e.g. rescheduling a cancelled appointment). */
export class InvalidStateError extends RepositoryError {
  override readonly name = "InvalidStateError";
  /** The record's current state, e.g. "cancelled". */
  readonly state: string;

  constructor(state: string) {
    super(`The record is ${state}`);
    this.state = state;
  }
}
