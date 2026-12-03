import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, describe, it } from "node:test";

import { sql, type Kysely } from "kysely";

import { describeIdempotencyStoreContract, describeRealtimeTicketStoreContract } from "../contracts/expiring-stores.contract.js";
import { integrationSkip, loadIntegrationConfig } from "../helpers/integration.js";

process.env["LOG_LEVEL"] = "error";
const { createDatabase } = await import("../../src/infrastructure/database/database.js");
const { createMigrator } = await import("../../src/infrastructure/database/migrator.js");
const { SqlServerRealtimeTicketStore } = await import("../../src/modules/realtime/realtime-ticket.sqlserver.store.js");
const { SqlServerIdempotencyStore } = await import("../../src/services/idempotency.sqlserver.store.js");
type Database = import("../../src/infrastructure/database/database.types.js").Database;

let db: Kysely<Database> | undefined;

/** The shared test database, migrated, with both tables empty. */
async function emptyDatabase(): Promise<Kysely<Database>> {
  if (db === undefined) {
    db = createDatabase(loadIntegrationConfig().settings);
    const { error } = await createMigrator(db).migrateToLatest();
    assert.equal(error, undefined);
  }
  await db.deleteFrom("RealtimeTickets").execute();
  await db.deleteFrom("IdempotencyKeys").execute();
  return db;
}

async function closeDatabase(): Promise<void> {
  if (db === undefined) return;
  await db.deleteFrom("RealtimeTickets").execute();
  await db.deleteFrom("IdempotencyKeys").execute();
  await db.destroy();
  db = undefined;
}

describeRealtimeTicketStoreContract("SQL Server (VoiceAgentTest)", {
  skip: integrationSkip,
  create: async (options) => new SqlServerRealtimeTicketStore(await emptyDatabase(), options),
});

describeIdempotencyStoreContract("SQL Server (VoiceAgentTest)", {
  skip: integrationSkip,
  create: async (options) => new SqlServerIdempotencyStore(await emptyDatabase(), options),
});

describe("SQL Server stores: storage details", { skip: integrationSkip }, () => {
  after(closeDatabase);

  it("stores only the SHA-256 hash of a ticket, never the ticket itself", async () => {
    const connection = await emptyDatabase();
    const store = new SqlServerRealtimeTicketStore(connection);
    const { ticket } = await store.issue({ id: "alice", roles: ["doctor"], method: "mock" }, 30_000);
    const rows = await connection.selectFrom("RealtimeTickets").selectAll().execute();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.TokenHash, createHash("sha256").update(ticket).digest("hex"));
    assert.ok(!JSON.stringify(rows).includes(ticket.slice(3)), "no column contains the ticket");
  });

  it("a ticket issued through one store instance is consumed through another (a second server)", async () => {
    const connection = await emptyDatabase();
    const { ticket } = await new SqlServerRealtimeTicketStore(connection).issue({ id: "bob", roles: ["patient"], method: "mock" }, 30_000);
    assert.equal((await new SqlServerRealtimeTicketStore(connection).consume(ticket))?.id, "bob");
    assert.equal(await new SqlServerRealtimeTicketStore(connection).consume(ticket), null);
  });

  it("rejects idempotency keys longer than the column instead of truncating them", async () => {
    const store = new SqlServerIdempotencyStore(await emptyDatabase());
    await assert.rejects(store.begin("x".repeat(201)), RangeError);
    await assert.rejects(store.begin(""), RangeError);
  });

  it("deleteExpired uses DELETE TOP (n) with a validated limit", async () => {
    const connection = await emptyDatabase();
    const store = new SqlServerRealtimeTicketStore(connection);
    await assert.rejects(store.deleteExpired(0), RangeError);
    await assert.rejects(store.deleteExpired(1.5), RangeError);
    const compiled = connection.deleteFrom("RealtimeTickets").top(500).where("ExpiresAt", "<=", new Date()).compile();
    assert.match(compiled.sql, /^delete top\(500\) from "RealtimeTickets"/);
    const { rows } = await sql<{ name: string }>`
      SELECT name FROM sys.indexes WHERE name IN (N'IX_RealtimeTickets_ExpiresAt', N'IX_IdempotencyKeys_ExpiresAt') ORDER BY name
    `.execute(connection);
    assert.deepEqual(rows.map((row) => row.name), ["IX_IdempotencyKeys_ExpiresAt", "IX_RealtimeTickets_ExpiresAt"]);
  });
});
