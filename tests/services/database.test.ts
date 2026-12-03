import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ConnectionError, RequestError } from "tedious";

import { captureOutput } from "../helpers/capture-output.js";
import { withFakeTime } from "../helpers/fake-time.js";
import { PRODUCTION_ENV } from "../helpers/production-env.js";

// No database is needed (or touched) anywhere in this file.
process.env["LOG_LEVEL"] = "error";
const { getLoggableConfig, loadConfig } = await import("../../src/config/index.js");
const { ConfigValidationError } = await import("../../src/config/env-reader.js");
const { DatabaseConnectionError, DatabaseQueryError, describeDatabaseError, getUniqueViolation } = await import(
  "../../src/infrastructure/database/database-errors.js"
);
const { escapeLikePattern, fromRowVersion, isGuid, toRowVersions } = await import("../../src/infrastructure/database/query-helpers.js");
const { InMemoryDoctorRepository } = await import("../../src/modules/doctors/doctor.repository.js");
const { SqlServerDoctorRepository } = await import("../../src/modules/doctors/doctor.sqlserver.repository.js");
const { waitForDatabase } = await import("../../src/infrastructure/database/database-startup.js");
const { migrations } = await import("../../src/infrastructure/database/migrations/index.js");
const { createReadinessService } = await import("../../src/services/readiness.service.js");
const { createDependencies } = await import("../../src/dependencies.js");
const { TimeoutError } = await import("../../src/utils/async.js");
const { logger } = await import("../../src/utils/logger.js");
type HealthCheck = import("../../src/interfaces/system.interface.js").HealthCheck;

const PASSWORD = "Unit-Test-Pa55word!-must-never-appear";
const SQL_ENV = {
  NODE_ENV: "development",
  DATA_PROVIDER: "sqlserver",
  DB_HOST: "localhost",
  DB_NAME: "VoiceAgentDev",
  DB_USER: "voice_agent_app",
  DB_PASSWORD: PASSWORD,
};

function issuesOf(env: Record<string, string>): string {
  try {
    loadConfig(env);
  } catch (error) {
    assert.ok(error instanceof ConfigValidationError);
    return error.message;
  }
  assert.fail("expected loadConfig to throw");
}

function sqlServerOf(env: Record<string, string>) {
  const { database } = loadConfig(env);
  assert.equal(database.provider, "sqlserver");
  return database.sqlServer;
}

describe("Database configuration", () => {
  it("defaults to the memory provider in development and test, and then ignores DB_* variables", () => {
    assert.deepEqual(loadConfig({ NODE_ENV: "development" }).database, { provider: "memory" });
    assert.deepEqual(loadConfig({ NODE_ENV: "test", DB_PORT: "not-a-port", DB_ENCRYPT: "maybe" }).database, { provider: "memory" });
  });

  it("reads SQL Server settings with safe defaults", () => {
    assert.deepEqual(sqlServerOf(SQL_ENV), {
      host: "localhost",
      port: 1433,
      database: "VoiceAgentDev",
      user: "voice_agent_app",
      password: PASSWORD,
      encrypt: true,
      trustServerCertificate: false,
      pool: { min: 0, max: 10 },
      connectTimeoutMs: 15_000,
      requestTimeoutMs: 15_000,
    });
    const tuned = sqlServerOf({ ...SQL_ENV, DB_PORT: "14330", DB_POOL_MIN: "2", DB_POOL_MAX: "20", DB_TRUST_SERVER_CERTIFICATE: "TRUE" });
    assert.deepEqual([tuned.port, tuned.pool.min, tuned.pool.max, tuned.trustServerCertificate], [14330, 2, 20, true]);
  });

  it("production defaults to sqlserver and names every missing variable", () => {
    const message = issuesOf({ NODE_ENV: "production", CORS_ORIGIN: "https://app.example.com" });
    for (const name of ["DB_HOST", "DB_NAME", "DB_USER", "DB_PASSWORD"]) assert.match(message, new RegExp(`${name} is required`));
    assert.equal(loadConfig(PRODUCTION_ENV).database.provider, "sqlserver");
  });

  it("production rejects the memory provider, unencrypted connections and trusting any certificate", () => {
    assert.match(issuesOf({ ...PRODUCTION_ENV, DATA_PROVIDER: "memory" }), /DATA_PROVIDER must be sqlserver in production/);
    assert.match(issuesOf({ ...PRODUCTION_ENV, DB_ENCRYPT: "false" }), /DB_ENCRYPT must be true in production/);
    assert.match(issuesOf({ ...PRODUCTION_ENV, DB_TRUST_SERVER_CERTIFICATE: "true" }), /DB_TRUST_SERVER_CERTIFICATE=true is development-only/);
    // Both are fine outside production (local SQL Server Express uses a self-signed certificate).
    assert.equal(sqlServerOf({ ...SQL_ENV, DB_TRUST_SERVER_CERTIFICATE: "true", DB_ENCRYPT: "false" }).encrypt, false);
  });

  it("validates every value with a clear message, all at once", () => {
    const message = issuesOf({
      ...SQL_ENV,
      DATA_PROVIDER: "sqlserver",
      DB_PORT: "70000",
      DB_POOL_MIN: "5",
      DB_POOL_MAX: "2",
      DB_ENCRYPT: "yes",
      DB_CONNECT_TIMEOUT_MS: "10",
      DB_REQUEST_TIMEOUT_MS: "abc",
      DB_NAME: "Voice]; DROP DATABASE x;--",
    });
    for (const expected of [
      /DB_PORT must be an integer between 1 and 65535/,
      /DB_POOL_MIN must not be greater than DB_POOL_MAX/,
      /DB_ENCRYPT must be true or false/,
      /DB_CONNECT_TIMEOUT_MS must be an integer/,
      /DB_REQUEST_TIMEOUT_MS must be an integer/,
      /DB_NAME may only contain letters, digits/,
    ]) {
      assert.match(message, expected);
    }
    assert.match(issuesOf({ ...SQL_ENV, DATA_PROVIDER: "mongodb" }), /DATA_PROVIDER must be one of: memory, sqlserver/);
  });

  it("rejects SSMS-style HOST\\INSTANCE names: Node needs a host and a TCP port", () => {
    assert.match(issuesOf({ ...SQL_ENV, DB_HOST: "MYPC\\SQLEXPRESS" }), /DB_HOST must be a host name or IP address only/);
  });

  it("tests read TEST_DB_NAME (never DB_NAME), which must contain 'test' and differ from DB_NAME", () => {
    const testEnv = { ...SQL_ENV, NODE_ENV: "test", TEST_DB_NAME: "VoiceAgentTest" };
    assert.equal(sqlServerOf(testEnv).database, "VoiceAgentTest");
    assert.match(issuesOf({ ...SQL_ENV, NODE_ENV: "test" }), /TEST_DB_NAME is required/);
    assert.match(issuesOf({ ...testEnv, TEST_DB_NAME: "VoiceAgentDev2" }), /TEST_DB_NAME must contain "test"/);
    assert.match(issuesOf({ ...testEnv, DB_NAME: "VoiceAgentTest" }), /TEST_DB_NAME must be different from DB_NAME/);
  });

  it("never echoes DB_PASSWORD: not in validation errors, the loggable config or log lines", async () => {
    const message = issuesOf({ ...SQL_ENV, DB_PORT: "0" });
    assert.ok(!message.includes(PASSWORD), "password leaked into a validation error");

    const appConfig = loadConfig(SQL_ENV);
    const loggable = JSON.stringify(getLoggableConfig(appConfig));
    assert.ok(!loggable.includes(PASSWORD), "password leaked into the loggable config");
    assert.match(loggable, /"provider":"sqlserver"/);

    // Even if someone logs the raw settings object, the redaction safety net hides it.
    assert.equal(appConfig.database.provider, "sqlserver");
    const settings = appConfig.database.provider === "sqlserver" ? appConfig.database.sqlServer : undefined;
    const output = await captureOutput(async () => logger.error("deliberately logging settings", { settings }));
    assert.ok(!output.includes(PASSWORD), "password leaked into a log line");
    assert.match(output, /\[REDACTED\]/);
  });
});

describe("Database error classification (secret-free messages)", () => {
  const target = { host: "localhost", port: 1433, database: "VoiceAgentDev", user: "voice_agent_app" };
  const socketError = (code: string, message = code) => Object.assign(new Error(message), { code });

  it("login failed: not transient, names the user and what to check", () => {
    const failure = describeDatabaseError(new ConnectionError("Login failed for user 'voice_agent_app'.", "ELOGIN"), target);
    assert.equal(failure.code, "LOGIN_FAILED");
    assert.equal(failure.transient, false);
    assert.match(failure.message, /user "voice_agent_app".*DB_USER and DB_PASSWORD.*mixed mode/s);
  });

  it("database missing: SQL Server sends 4060 then 18456, and tedious reports only 'Login failed'", () => {
    // What actually arrives: the LAST message, plus the numbers SqlServerConnection recorded.
    const error = Object.assign(new ConnectionError("Login failed for user 'voice_agent_app'.", "ELOGIN"), {
      sqlErrorNumbers: [4060, 18456],
    });
    const failure = describeDatabaseError(error, target);
    assert.deepEqual([failure.code, failure.transient], ["DATABASE_NOT_FOUND", false]);
    assert.match(failure.message, /"VoiceAgentDev" does not exist/);
    const byMessage = new ConnectionError('Cannot open database "VoiceAgentDev" requested by the login. The login failed.', "ELOGIN");
    assert.equal(describeDatabaseError(byMessage).code, "DATABASE_NOT_FOUND");
  });

  it("connection refused (TCP/IP disabled, wrong port, server down): transient, explains TCP/IP", () => {
    const refused = new AggregateError([socketError("ECONNREFUSED"), socketError("ECONNREFUSED")], "Could not connect (sequence)");
    const error = new ConnectionError("Failed to connect to localhost:1433 - Could not connect (sequence)", "ESOCKET", { cause: refused });
    const failure = describeDatabaseError(error, target);
    assert.deepEqual([failure.code, failure.transient], ["CONNECTION_REFUSED", true]);
    assert.match(failure.message, /localhost:1433.*TCP\/IP is enabled.*SQL Server Configuration Manager/s);
  });

  it("unknown host, timeouts (driver, pool or our own) and certificate problems", () => {
    const dns = new ConnectionError("Failed to connect to nope:1433 - getaddrinfo ENOTFOUND nope", "ESOCKET", { cause: socketError("ENOTFOUND") });
    assert.equal(describeDatabaseError(dns).code, "HOST_NOT_FOUND");
    assert.equal(describeDatabaseError(new ConnectionError("Failed to connect to x:1433 in 15000ms", "ETIMEOUT")).code, "TIMEOUT");
    assert.equal(describeDatabaseError(new TimeoutError(2_000)).code, "TIMEOUT");

    const cert = new ConnectionError("Failed to connect to x:1433 - self-signed certificate in certificate chain", "ESOCKET", {
      cause: socketError("SELF_SIGNED_CERT_IN_CHAIN"),
    });
    const failure = describeDatabaseError(cert);
    assert.deepEqual([failure.code, failure.transient], ["CERTIFICATE", false]);
    assert.match(failure.message, /DB_TRUST_SERVER_CERTIFICATE=true for development only/);
  });

  it("unknown errors report codes only: raw driver text can contain patient data", () => {
    const error = Object.assign(
      new RequestError("Violation of UNIQUE KEY constraint 'UQ_Doctors_Email'. The duplicate key value is (jane.roe@example.com).", "EREQUEST"),
      { number: 2627 },
    );
    const failure = describeDatabaseError(error, target);
    assert.equal(failure.code, "UNKNOWN");
    assert.match(failure.message, /code EREQUEST, SQL error 2627/);
    assert.ok(!failure.message.includes("jane.roe@example.com"));
  });
});

describe("waitForDatabase: startup retries with exponential backoff (fake time)", () => {
  const refused = () => new ConnectionError("Failed to connect", "ESOCKET", { cause: Object.assign(new Error("x"), { code: "ECONNREFUSED" }) });

  it("retries transient failures 0.5 s, 1 s, 2 s apart, then succeeds", async () => {
    await withFakeTime(async (clock) => {
      const calls: number[] = [];
      const delays: number[] = [];
      const attempts = await clock.run(
        waitForDatabase({
          ping: async () => {
            calls.push(clock.now);
            if (calls.length < 4) throw refused();
          },
          onRetry: ({ delayMs }) => delays.push(delayMs),
        }),
      );
      assert.equal(attempts, 4);
      assert.deepEqual(calls, [0, 500, 1_500, 3_500]);
      assert.deepEqual(delays, [500, 1_000, 2_000]);
    });
  });

  it("gives up after maxAttempts with the classified failure", async () => {
    await withFakeTime(async (clock) => {
      const calls: number[] = [];
      const run = waitForDatabase({
        ping: async () => {
          calls.push(clock.now);
          throw refused();
        },
      });
      await assert.rejects(clock.run(run), (error: unknown) => {
        assert.ok(error instanceof DatabaseConnectionError);
        assert.equal(error.attempts, 5);
        assert.equal(error.failure.code, "CONNECTION_REFUSED");
        assert.match(error.message, /^CONNECTION_REFUSED: .*\(after 5 attempts\)$/s);
        return true;
      });
      assert.deepEqual(calls, [0, 500, 1_500, 3_500, 7_500]);
    });
  });

  it("caps the delay at maxDelayMs", async () => {
    await withFakeTime(async (clock) => {
      const calls: number[] = [];
      const run = waitForDatabase({
        ping: async () => {
          calls.push(clock.now);
          throw refused();
        },
        maxAttempts: 4,
        initialDelayMs: 1_000,
        maxDelayMs: 1_500,
      });
      await assert.rejects(clock.run(run), DatabaseConnectionError);
      assert.deepEqual(calls, [0, 1_000, 2_500, 4_000]);
    });
  });

  it("does not retry permanent failures (a wrong password stays wrong, and retries can lock the login)", async () => {
    let calls = 0;
    await assert.rejects(
      waitForDatabase({
        ping: async () => {
          calls += 1;
          throw new ConnectionError("Login failed for user 'x'.", "ELOGIN");
        },
      }),
      (error: unknown) => error instanceof DatabaseConnectionError && error.failure.code === "LOGIN_FAILED" && error.attempts === 1,
    );
    assert.equal(calls, 1);
  });
});

describe("Readiness service", () => {
  const up: HealthCheck = { name: "cache", check: async () => undefined };
  const down: HealthCheck = {
    name: "database",
    check: async () => Promise.reject(new Error("Failed to connect to sql-prod-01:1433")),
    describeFailure: () => "CONNECTION_REFUSED",
  };

  it("is ready with no dependencies (memory provider)", async () => {
    assert.deepEqual(await createReadinessService([], { includeReasons: true }).check(), { status: "ready", checks: {} });
  });

  it("is not ready if any check fails; reasons only when allowed", async () => {
    const withReasons = await createReadinessService([up, down], { includeReasons: true }).check();
    assert.equal(withReasons.status, "not_ready");
    assert.equal(withReasons.checks["cache"]?.status, "up");
    assert.equal(withReasons.checks["database"]?.status, "down");
    assert.equal(withReasons.checks["database"]?.reason, "CONNECTION_REFUSED");

    const production = await createReadinessService([down], { includeReasons: false }).check();
    assert.equal(production.checks["database"]?.status, "down");
    assert.equal("reason" in (production.checks["database"] ?? {}), false);
    assert.ok(!JSON.stringify(production).includes("sql-prod-01"));
  });

  it("a hanging check is down after exactly the timeout (fake time)", async () => {
    await withFakeTime(async (clock) => {
      const hanging: HealthCheck = { name: "database", check: () => new Promise(() => undefined) };
      const report = await clock.run(createReadinessService([hanging], { includeReasons: true, timeoutMs: 2_000 }).check());
      assert.deepEqual(report.checks["database"], { status: "down", latencyMs: 2_000, reason: "TIMEOUT" });
    });
  });

  it("a check that throws synchronously is reported, not crashed on", async () => {
    const broken: HealthCheck = {
      name: "database",
      check: () => {
        throw new Error("boom");
      },
    };
    const report = await createReadinessService([broken], { includeReasons: true }).check();
    assert.equal(report.checks["database"]?.reason, "UNAVAILABLE");
  });
});

describe("Composition root and migrations", () => {
  it("memory provider: no database and no readiness checks", () => {
    const deps = createDependencies(loadConfig({ NODE_ENV: "development" }));
    assert.equal(deps.database, null);
    assert.deepEqual(deps.healthChecks, []);
  });

  it("sqlserver provider: one lazily-connecting Kysely instance and a 'database' readiness check", async () => {
    const deps = createDependencies(loadConfig({ ...SQL_ENV, DB_HOST: "sql.invalid" }));
    assert.ok(deps.database !== null);
    assert.deepEqual(
      deps.healthChecks.map((check) => check.name),
      ["database"],
    );
    await deps.database.destroy(); // nothing was ever opened, so this returns at once
    assert.equal(createDependencies(loadConfig(SQL_ENV), { database: null }).database, null, "tests can opt out");
  });

  it("DATA_PROVIDER picks the doctor repository: memory → in-memory, sqlserver → SQL Server", async () => {
    assert.ok(createDependencies(loadConfig({ NODE_ENV: "development" })).doctorRepository instanceof InMemoryDoctorRepository);
    const deps = createDependencies(loadConfig({ ...SQL_ENV, DB_HOST: "sql.invalid" }));
    assert.ok(deps.doctorRepository instanceof SqlServerDoctorRepository);
    await deps.database?.destroy();
  });

  it("migrations are uniquely named in run order, and every one can be rolled back", () => {
    const names = Object.keys(migrations);
    assert.ok(names.length >= 1);
    assert.deepEqual([...names].sort(), names, "listed in the order Kysely runs them");
    for (const name of names) {
      assert.match(name, /^\d{4}_\d{2}_\d{2}_\d{3}_[a-z0-9_]+$/);
      assert.equal(typeof migrations[name]?.up, "function", `${name}.up`);
      assert.equal(typeof migrations[name]?.down, "function", `${name}.down`);
    }
  });
});

describe("SQL query helpers", () => {
  it("escapeLikePattern makes %, _ and [ literal by wrapping them in brackets", () => {
    assert.equal(escapeLikePattern("50%_off [sale]"), "50[%][_]off [[]sale]");
    assert.equal(escapeLikePattern("plain text"), "plain text");
  });

  it("isGuid accepts any 8-4-4-4-12 hex GUID (also NEWSEQUENTIALID values), nothing else", () => {
    assert.equal(isGuid("B5A3E7F0-1C2D-EF11-8A4B-00155D012345"), true);
    assert.equal(isGuid("6f1d3c8e-2b7a-4c1e-9f00-000000000000"), true);
    for (const value of ["", "123", "6f1d3c8e-2b7a-4c1e-9f00-00000000000", "6f1d3c8e2b7a4c1e9f00000000000000", "' OR 1=1 --"]) {
      assert.equal(isGuid(value), false, value);
    }
  });

  it("ROWVERSION ↔ version token: 8 bytes ↔ 16 uppercase hex; malformed tokens are dropped", () => {
    const bytes = Buffer.from([0, 0, 0, 0, 0, 0, 0x07, 0xd1]);
    assert.equal(fromRowVersion(bytes), "00000000000007D1");
    assert.deepEqual(toRowVersions(["00000000000007d1", "nope", "00", "00000000000007D1X"]), [bytes]);
  });

  it("getUniqueViolation returns only the constraint or index name, never the duplicate value", () => {
    const constraint = Object.assign(
      new RequestError("Violation of UNIQUE KEY constraint 'UQ_Doctors_Email'. Cannot insert duplicate key in object 'dbo.Doctors'. The duplicate key value is (jane.roe@example.com).", "EREQUEST"),
      { number: 2627 },
    );
    assert.equal(getUniqueViolation(constraint), "UQ_Doctors_Email");
    const index = Object.assign(
      new RequestError("Cannot insert duplicate key row in object 'dbo.ChatRooms' with unique index 'UX_ChatRooms_DirectPair'. The duplicate key value is (a, b).", "EREQUEST"),
      { number: 2601 },
    );
    assert.equal(getUniqueViolation(index), "UX_ChatRooms_DirectPair");
    const truncation = Object.assign(new RequestError("String or binary data would be truncated", "EREQUEST"), { number: 2628 });
    assert.equal(getUniqueViolation(truncation), undefined);
    assert.equal(getUniqueViolation(new Error("Violation of UNIQUE KEY constraint 'UQ_X'")), undefined, "needs a SQL error number");
    assert.equal(getUniqueViolation("text"), undefined);
  });

  it("DatabaseQueryError keeps the classification but never SQL Server's text or the original error", () => {
    const original = Object.assign(
      new RequestError("String or binary data would be truncated in table 'dbo.Doctors', column 'LastName'. Truncated value: 'Jane Roe'.", "EREQUEST"),
      { number: 2628 },
    );
    const safe = new DatabaseQueryError(original);
    assert.equal(safe.code, "UNKNOWN");
    assert.match(safe.message, /SQL error 2628/);
    assert.doesNotMatch(safe.message, /Jane|Roe|LastName|dbo/);
    assert.equal(safe.cause, undefined);
  });
});
