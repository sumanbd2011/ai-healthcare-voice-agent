import { createRequire } from "node:module";

import { Kysely, MssqlDialect, sql } from "kysely";
import type * as TarnModule from "tarn";
import type * as TediousModule from "tedious";

import type { SqlServerConfig } from "../../interfaces/app-config.interface.js";
import type { HealthCheck } from "../../interfaces/system.interface.js";
import { describeDatabaseError } from "./database-errors.js";
import type { Database } from "./database.types.js";

/** Shown in SQL Server's session list (sys.dm_exec_sessions.program_name), so a DBA can tell who is connected. */
const APPLICATION_NAME = "voice-service";

// The driver (tedious) and pool (tarn) take ~0.5 s to load, and most processes never need
// them: memory mode, and every unit-test process. They are CommonJS packages, so they can be
// loaded synchronously on first use instead of at import time.
const requireCommonJs = createRequire(import.meta.url);

/**
 * A tedious connection that remembers the SQL Server error numbers sent while logging in.
 * For a missing database SQL Server sends 4060 ("Cannot open database") and THEN 18456
 * ("Login failed"); tedious reports only the last one, which would hide the real cause.
 * The numbers are attached to the connect error as `sqlErrorNumbers`.
 */
function defineSqlServerConnection(Tedious: typeof TediousModule) {
  return class SqlServerConnection extends Tedious.Connection {
    override connect(listener?: (error?: Error) => void): void {
      const numbers: number[] = [];
      const record = (token: { number: number }): void => {
        numbers.push(token.number);
      };
      this.on("errorMessage", record);
      super.connect((error) => {
        this.off("errorMessage", record); // later query errors are not login errors
        if (error) Object.assign(error, { sqlErrorNumbers: numbers });
        listener?.(error);
      });
    }
  };
}

/**
 * Creates THE Kysely instance for the process. It owns a connection pool (tarn) of
 * tedious connections; Kysely borrows a connection per query (or per transaction)
 * and gives it back afterwards.
 *
 * Nothing connects here: the first connection is opened by the first query. Call
 * `destroy()` once at shutdown to close every pooled connection.
 */
export function createDatabase(settings: SqlServerConfig): Kysely<Database> {
  const Tedious = requireCommonJs("tedious") as typeof TediousModule;
  const Tarn = requireCommonJs("tarn") as typeof TarnModule;
  const SqlServerConnection = defineSqlServerConnection(Tedious);

  const dialect = new MssqlDialect({
    tarn: {
      ...Tarn,
      options: {
        min: settings.pool.min,
        max: settings.pool.max,
        // Waiting for a free connection (or for a new one to open) must not take longer
        // than opening one. The extra second lets tedious report its own, clearer error first.
        acquireTimeoutMillis: settings.connectTimeoutMs + 1_000,
        createTimeoutMillis: settings.connectTimeoutMs + 1_000,
        // Pass the real connect error (login failed, refused, ...) to the waiting query
        // instead of retrying silently until a generic pool timeout.
        propagateCreateError: true,
        idleTimeoutMillis: 30_000,
      },
    },
    tedious: {
      ...Tedious,
      // Kysely sends every JS Date as TYPES.DateTime, the legacy DATETIME type that rounds to
      // 1/300 s (…05.678 → …05.677). Mapping that slot to DATETIME2 keeps milliseconds exact.
      TYPES: { ...Tedious.TYPES, DateTime: Tedious.TYPES.DateTime2 },
      connectionFactory: () =>
        new SqlServerConnection({
          server: settings.host,
          authentication: {
            type: "default", // SQL Server authentication (login + password)
            options: { userName: settings.user, password: settings.password },
          },
          options: {
            port: settings.port,
            database: settings.database,
            encrypt: settings.encrypt,
            trustServerCertificate: settings.trustServerCertificate,
            connectTimeout: settings.connectTimeoutMs,
            requestTimeout: settings.requestTimeoutMs,
            appName: APPLICATION_NAME,
            // DATETIME2 values are read and written as UTC (tedious' default, stated for clarity).
            useUTC: true,
          },
        }),
    },
  });

  return new Kysely<Database>({ dialect });
}

/** Cheapest possible round trip: proves a connection can be borrowed and SQL Server answers. */
export async function pingDatabase(db: Kysely<Database>): Promise<void> {
  await sql`SELECT 1 AS ok`.execute(db);
}

/** The readiness check for GET /api/v1/health/ready. Reports only a classification code, never driver text. */
export function createDatabaseHealthCheck(db: Kysely<Database>): HealthCheck {
  return {
    name: "database",
    check: () => pingDatabase(db),
    describeFailure: (error) => describeDatabaseError(error).code,
  };
}
