import assert from "node:assert/strict";

import type { Kysely } from "kysely";

import { describePatientRepositoryContract } from "../contracts/patient-repository.contract.js";
import { integrationSkip, loadIntegrationConfig } from "../helpers/integration.js";

process.env["LOG_LEVEL"] = "error";
const { createDatabase } = await import("../../src/infrastructure/database/database.js");
const { createMigrator } = await import("../../src/infrastructure/database/migrator.js");
const { SqlServerPatientRepository, SqlServerPhiAccessLogRepository } = await import(
  "../../src/modules/patients/patient.sqlserver.repository.js"
);
type Database = import("../../src/infrastructure/database/database.types.js").Database;

let db: Kysely<Database> | undefined;

async function emptyDatabase(): Promise<Kysely<Database>> {
  if (db === undefined) {
    db = createDatabase(loadIntegrationConfig().settings);
    const { error } = await createMigrator(db).migrateToLatest();
    assert.equal(error, undefined);
  }
  await db.deleteFrom("PhiAccessLog").execute();
  await db.deleteFrom("Patients").execute();
  return db;
}

describePatientRepositoryContract("SQL Server (VoiceAgentTest)", {
  skip: integrationSkip,
  create: async () => {
    const connection = await emptyDatabase();
    return { patients: new SqlServerPatientRepository(connection), accessLog: new SqlServerPhiAccessLogRepository(connection) };
  },
  close: async () => {
    if (db === undefined) return;
    await db.deleteFrom("PhiAccessLog").execute();
    await db.deleteFrom("Patients").execute();
    await db.destroy();
  },
});
