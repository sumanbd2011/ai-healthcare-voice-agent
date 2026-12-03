/**
 * Database migration command line:
 *
 *   npm run db:migrate          apply every pending migration   (DB_NAME)
 *   npm run db:migrate:down     roll back the most recent one   (DB_NAME)
 *   npm run db:status           list applied / pending          (DB_NAME)
 *   ...:test variants           the same against TEST_DB_NAME
 *
 * After `npm run build`: node dist/infrastructure/database/migrate.cli.js <latest|down|status> [--test]
 *
 * It uses the same validated configuration as the app (forced to DATA_PROVIDER=sqlserver).
 * Output goes to the console on purpose: this is a human-facing tool, not the service log.
 */
import type { MigrationResult } from "kysely/migration";

import { loadConfig } from "../../config/index.js";
import { ConfigValidationError } from "../../config/env-reader.js";
import type { SqlServerConfig } from "../../interfaces/app-config.interface.js";
import { createDatabase, pingDatabase } from "./database.js";
import { DatabaseConnectionError, describeDatabaseError, type DatabaseTarget } from "./database-errors.js";
import { waitForDatabase } from "./database-startup.js";
import { createMigrator, MIGRATION_TABLE } from "./migrator.js";

const COMMANDS = ["latest", "down", "status"] as const;
type Command = (typeof COMMANDS)[number];

const USAGE = "Usage: migrate.cli <latest|down|status> [--test]";

function parseArgs(args: readonly string[]): { command: Command; useTestDatabase: boolean } | undefined {
  const flags = args.filter((arg) => arg.startsWith("--"));
  const positional = args.filter((arg) => !arg.startsWith("--"));
  const command = COMMANDS.find((candidate) => candidate === positional[0]);
  if (command === undefined || positional.length !== 1 || flags.some((flag) => flag !== "--test")) return undefined;
  return { command, useTestDatabase: flags.includes("--test") };
}

function printResults(results: readonly MigrationResult[] | undefined, nothingMessage: string): void {
  if (results === undefined || results.length === 0) {
    console.log(nothingMessage);
    return;
  }
  for (const { migrationName, direction, status } of results) {
    console.log(`  [${status === "Success" ? "ok" : status}] ${direction.toLowerCase().padEnd(4)} ${migrationName}`);
  }
}

/** The app's own config validation, forced to SQL Server. Prints the issues and returns undefined when invalid. */
function loadSqlServerSettings(useTestDatabase: boolean): SqlServerConfig | undefined {
  try {
    const { database } = loadConfig({
      ...process.env,
      DATA_PROVIDER: "sqlserver",
      // NODE_ENV=test makes the config read TEST_DB_NAME instead of DB_NAME.
      ...(useTestDatabase ? { NODE_ENV: "test" } : {}),
    });
    return database.provider === "sqlserver" ? database.sqlServer : undefined;
  } catch (error) {
    console.error(error instanceof ConfigValidationError ? error.message : "Could not load configuration");
    return undefined;
  }
}

async function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed === undefined) {
    console.error(USAGE);
    return 2;
  }

  const settings = loadSqlServerSettings(parsed.useTestDatabase);
  if (settings === undefined) return 1;

  const target: DatabaseTarget = settings;
  console.log(`Database: ${settings.database} on ${settings.host}:${settings.port} as ${settings.user}`);

  const db = createDatabase(settings);
  try {
    await waitForDatabase({ ping: () => pingDatabase(db), maxAttempts: 1, describe: (error) => describeDatabaseError(error, target) });

    const migrator = createMigrator(db);
    if (parsed.command === "status") {
      const all = await migrator.getMigrations();
      for (const { name, executedAt } of all) {
        console.log(`  ${executedAt ? `applied ${executedAt.toISOString()}` : "pending                          "}  ${name}`);
      }
      const pending = all.filter((migration) => migration.executedAt === undefined).length;
      console.log(`${all.length - pending} applied, ${pending} pending (history table dbo.${MIGRATION_TABLE})`);
      return 0;
    }

    const { error, results } =
      parsed.command === "latest" ? await migrator.migrateToLatest() : await migrator.migrateDown();
    printResults(results, parsed.command === "latest" ? "Already up to date." : "Nothing to roll back.");
    if (error !== undefined) {
      const failure = describeDatabaseError(error, target);
      console.error(`Migration failed: ${failure.code}: ${failure.message}`);
      // Schema statements carry no patient data, so SQL Server's own text is shown to help fix the migration.
      if (failure.code === "UNKNOWN" && error instanceof Error) console.error(`SQL Server said: ${error.message}`);
      return 1;
    }
    return 0;
  } catch (error) {
    console.error(
      error instanceof DatabaseConnectionError ? error.message : describeDatabaseError(error, target).message,
    );
    return 1;
  } finally {
    await db.destroy();
  }
}

process.exitCode = await main();
