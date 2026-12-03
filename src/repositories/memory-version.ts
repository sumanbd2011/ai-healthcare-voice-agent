/**
 * Version tokens for in-memory repositories: the same shape as SQL Server's ROWVERSION
 * (8 bytes as 16 uppercase hex characters) and, like it, unique and increasing per process.
 */
let lastVersion = 0n;

export function nextVersion(): string {
  lastVersion += 1n;
  return lastVersion.toString(16).toUpperCase().padStart(16, "0");
}
