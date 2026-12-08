import assert from "node:assert/strict";

import type { Kysely } from "kysely";

import { describeTranscriptRepositoryContract, RETENTION_MS, T0 } from "../contracts/transcript-repository.contract.js";
import { integrationSkip, loadIntegrationConfig } from "../helpers/integration.js";

process.env["LOG_LEVEL"] = "error";
const { createDatabase } = await import("../../src/infrastructure/database/database.js");
const { createMigrator } = await import("../../src/infrastructure/database/migrator.js");
const { SqlServerCallRepository } = await import("../../src/modules/telephony/call.sqlserver.repository.js");
const { SqlServerTranscriptRepository } = await import("../../src/modules/telephony/transcripts/transcript.sqlserver.repository.js");
type Database = import("../../src/infrastructure/database/database.types.js").Database;

let db: Kysely<Database> | undefined;

async function clean(connection: Kysely<Database>): Promise<void> {
  await connection.deleteFrom("TranscriptAccessLog").execute();
  await connection.deleteFrom("CallTranscriptSegments").execute();
  await connection.deleteFrom("Calls").execute();
}

describeTranscriptRepositoryContract("SQL Server (VoiceAgentTest)", {
  skip: integrationSkip,
  create: async () => {
    if (db === undefined) {
      db = createDatabase(loadIntegrationConfig().settings);
      const { error } = await createMigrator(db).migrateToLatest();
      assert.equal(error, undefined);
    }
    await clean(db);
    let now = T0;
    return {
      calls: new SqlServerCallRepository(db),
      transcripts: new SqlServerTranscriptRepository(db, { retentionMs: RETENTION_MS, now: () => now }),
      setNow: (ms) => (now = ms),
    };
  },
  close: async () => {
    if (db === undefined) return;
    await clean(db);
    await db.destroy();
  },
});
