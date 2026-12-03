import type { Kysely } from "kysely";
import { Migrator } from "kysely/migration";

import type { Database } from "./database.types.js";
import { migrations } from "./migrations/index.js";

/** Kysely records applied migrations here (like EF Core's __EFMigrationsHistory). */
export const MIGRATION_TABLE = "SchemaMigrations";
export const MIGRATION_LOCK_TABLE = "SchemaMigrationsLock";

/**
 * The migrator only runs from the CLI (`npm run db:migrate`), never at app startup.
 * Concurrent runs are safe: Kysely takes an exclusive SQL Server app lock first
 * (sp_getapplock), so a second runner waits instead of applying the same step twice.
 */
export function createMigrator(db: Kysely<Database>): Migrator {
  return new Migrator({
    db,
    provider: { getMigrations: () => Promise.resolve({ ...migrations }) },
    migrationTableName: MIGRATION_TABLE,
    migrationLockTableName: MIGRATION_LOCK_TABLE,
  });
}
