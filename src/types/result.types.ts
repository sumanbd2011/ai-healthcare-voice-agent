/**
 * A value that is either a success (`ok: true`) or a failure (`ok: false`).
 * Useful when a failure is an expected outcome and throwing would be heavy-handed.
 */
export type Result<T, E = Error> = { ok: true; value: T } | { ok: false; error: E };

export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });

export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

/** Allows `null` in addition to `T`. */
export type Nullable<T> = T | null;
