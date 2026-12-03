import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";

import { sql, type Kysely } from "kysely";

import { captureOutput } from "../helpers/capture-output.js";
import { closedPort, integrationSkip, loadIntegrationConfig, realPassword } from "../helpers/integration.js";

// Debug level: if the password reached ANY log line, the capture below would see it.
process.env["LOG_LEVEL"] = "debug";
const { createDatabase, pingDatabase } = await import("../../src/infrastructure/database/database.js");
const { DatabaseConnectionError, describeDatabaseError } = await import("../../src/infrastructure/database/database-errors.js");
const { waitForDatabase } = await import("../../src/infrastructure/database/database-startup.js");
const { ConfigValidationError } = await import("../../src/config/env-reader.js");
type Database = import("../../src/infrastructure/database/database.types.js").Database;
type DatabaseFailureCode = import("../../src/infrastructure/database/database-errors.js").DatabaseFailureCode;

describe("SQL Server connectivity (VoiceAgentTest)", { skip: integrationSkip }, () => {
  let db: Kysely<Database>;
  before(() => {
    db = createDatabase(loadIntegrationConfig().settings);
  });
  after(() => db?.destroy());

  it("connects over TCP to the TEST database, never the development one", async () => {
    assert.equal(await waitForDatabase({ ping: () => pingDatabase(db) }), 1);
    const { rows } = await sql<{ name: string; app: string; transport: string }>`
      SELECT DB_NAME() AS name, APP_NAME() AS app, CONVERT(NVARCHAR(40), CONNECTIONPROPERTY('net_transport')) AS transport
    `.execute(db);
    assert.equal(rows[0]?.name, process.env["TEST_DB_NAME"]);
    assert.notEqual(rows[0]?.name, process.env["DB_NAME"]);
    assert.equal(rows[0]?.app, "voice-service", "visible to DBAs in sys.dm_exec_sessions");
    assert.equal(rows[0]?.transport, "TCP");
  });

  it("pools connections: 6 parallel queries share at most DB_POOL_MAX=2 sessions", async () => {
    const small = createDatabase(loadIntegrationConfig({ DB_POOL_MAX: "2" }).settings);
    try {
      const sessions = await Promise.all(
        Array.from({ length: 6 }, async () => {
          const { rows } = await sql<{ spid: number }>`WAITFOR DELAY '00:00:00.100'; SELECT @@SPID AS spid`.execute(small);
          return rows[0]?.spid;
        }),
      );
      const distinct = new Set(sessions);
      assert.ok(distinct.size >= 1 && distinct.size <= 2, `used ${distinct.size} sessions`);
    } finally {
      await small.destroy();
    }
  });
});

describe("SQL Server connection failures: classified, secret-free", { skip: integrationSkip }, () => {
  /** Tries to connect once with the given overrides; returns the failure and everything logged meanwhile. */
  async function failToConnect(overrides: Record<string, string>) {
    const { settings } = loadIntegrationConfig({ DB_CONNECT_TIMEOUT_MS: "5000", ...overrides });
    const db = createDatabase(settings);
    let caught: unknown;
    const output = await captureOutput(async () => {
      try {
        await waitForDatabase({ ping: () => pingDatabase(db), maxAttempts: 1, describe: (error) => describeDatabaseError(error, settings) });
      } catch (error) {
        caught = error;
      } finally {
        await db.destroy();
      }
    });
    assert.ok(caught instanceof DatabaseConnectionError, "expected a DatabaseConnectionError");
    return { error: caught, output };
  }

  function assertNoSecrets(texts: readonly string[], secrets: readonly string[]): void {
    for (const secret of secrets.filter((value) => value.length > 0)) {
      for (const text of texts) assert.ok(!text.includes(secret), "a password leaked into an error or log line");
    }
  }

  const cases: { name: string; code: DatabaseFailureCode; overrides: () => Promise<Record<string, string>> }[] = [
    { name: "wrong port / TCP/IP disabled", code: "CONNECTION_REFUSED", overrides: async () => ({ DB_HOST: "127.0.0.1", DB_PORT: String(await closedPort()) }) },
    { name: "database does not exist", code: "DATABASE_NOT_FOUND", overrides: async () => ({ TEST_DB_NAME: "VoiceAgentMissing_test" }) },
    { name: "untrusted (self-signed) certificate", code: "CERTIFICATE", overrides: async () => ({ DB_ENCRYPT: "true", DB_TRUST_SERVER_CERTIFICATE: "false" }) },
  ];

  for (const { name, code, overrides } of cases) {
    it(`${name} → ${code}`, async () => {
      const { error, output } = await failToConnect(await overrides());
      assert.equal(error.failure.code, code);
      assertNoSecrets([error.message, output], [realPassword()]);
    });
  }

  it("unknown login with a wrong password → LOGIN_FAILED, tried once (no lockout), password never shown", async () => {
    // A login that does not exist, so the real account's bad-password counter is never touched.
    const marker = `Wrong-${randomBytes(12).toString("hex")}`;
    const { error, output } = await failToConnect({ DB_USER: "voice_agent_no_such_login", DB_PASSWORD: marker });
    assert.equal(error.failure.code, "LOGIN_FAILED");
    assert.equal(error.attempts, 1);
    assert.match(error.message, /voice_agent_no_such_login/);
    assertNoSecrets([error.message, output], [marker, realPassword()]);
  });

  it("an SSMS-style HOST\\INSTANCE name is rejected by config validation, before any connection attempt", () => {
    assert.throws(
      () => loadIntegrationConfig({ DB_HOST: "localhost\\SQLEXPRESS" }),
      (error: unknown) => error instanceof ConfigValidationError && /DB_HOST must be a host name/.test(error.message),
    );
  });
});
