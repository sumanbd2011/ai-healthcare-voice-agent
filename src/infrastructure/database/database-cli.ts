/**
 * Shared by the database command-line tools (migrate.cli.ts, seed.cli.ts). Output goes to the
 * console on purpose: these are human-facing tools, not the service log.
 */
import { loadConfig } from "../../config/index.js";
import { ConfigValidationError } from "../../config/env-reader.js";
import type { AppConfig, SqlServerConfig } from "../../interfaces/app-config.interface.js";

export interface CliDatabaseSettings {
  readonly appConfig: AppConfig;
  readonly settings: SqlServerConfig;
}

/**
 * The app's own config validation, forced to SQL Server. Prints the issues (never secrets)
 * and returns undefined when invalid.
 */
export function loadSqlServerSettings(useTestDatabase: boolean): CliDatabaseSettings | undefined {
  try {
    const appConfig = loadConfig({
      ...process.env,
      DATA_PROVIDER: "sqlserver",
      // NODE_ENV=test makes the config read TEST_DB_NAME instead of DB_NAME.
      ...(useTestDatabase ? { NODE_ENV: "test" } : {}),
    });
    return appConfig.database.provider === "sqlserver" ? { appConfig, settings: appConfig.database.sqlServer } : undefined;
  } catch (error) {
    console.error(error instanceof ConfigValidationError ? error.message : "Could not load configuration");
    return undefined;
  }
}
