import assert from "node:assert/strict";

import type { Kysely } from "kysely";

import { describeCallRepositoryContract } from "../contracts/call-repository.contract.js";
import { integrationSkip, loadIntegrationConfig } from "../helpers/integration.js";

process.env["LOG_LEVEL"] = "error";
const { createDatabase } = await import("../../src/infrastructure/database/database.js");
const { createMigrator } = await import("../../src/infrastructure/database/migrator.js");
const { SqlServerPatientRepository } = await import("../../src/modules/patients/patient.sqlserver.repository.js");
const { SqlServerCallRepository } = await import("../../src/modules/telephony/call.sqlserver.repository.js");
type Database = import("../../src/infrastructure/database/database.types.js").Database;

let db: Kysely<Database> | undefined;

async function clean(connection: Kysely<Database>): Promise<void> {
  await connection.deleteFrom("Calls").execute();
  await connection.deleteFrom("Patients").execute();
}

describeCallRepositoryContract("SQL Server (VoiceAgentTest)", {
  skip: integrationSkip,
  create: async () => {
    if (db === undefined) {
      db = createDatabase(loadIntegrationConfig().settings);
      const { error } = await createMigrator(db).migrateToLatest();
      assert.equal(error, undefined);
    }
    await clean(db);
    return { patients: new SqlServerPatientRepository(db), calls: new SqlServerCallRepository(db) };
  },
  close: async () => {
    if (db === undefined) return;
    await clean(db);
    await db.destroy();
  },
});
