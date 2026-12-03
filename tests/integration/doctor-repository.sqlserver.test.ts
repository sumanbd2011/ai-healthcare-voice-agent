import assert from "node:assert/strict";

import type { Kysely } from "kysely";

import { describeDoctorRepositoryContract } from "../contracts/doctor-repository.contract.js";
import { integrationSkip, loadIntegrationConfig } from "../helpers/integration.js";

process.env["LOG_LEVEL"] = "error";
const { createDatabase } = await import("../../src/infrastructure/database/database.js");
const { createMigrator } = await import("../../src/infrastructure/database/migrator.js");
const { SqlServerDoctorRepository } = await import("../../src/modules/doctors/doctor.sqlserver.repository.js");
type Database = import("../../src/infrastructure/database/database.types.js").Database;

let db: Kysely<Database> | undefined;

/** One pool for the whole suite; migrated once, emptied before every test. */
async function database(): Promise<Kysely<Database>> {
  if (db === undefined) {
    db = createDatabase(loadIntegrationConfig().settings);
    const { error } = await createMigrator(db).migrateToLatest();
    assert.equal(error, undefined);
  }
  return db;
}

describeDoctorRepositoryContract("SqlServerDoctorRepository (VoiceAgentTest)", {
  skip: integrationSkip,
  create: async () => {
    const connection = await database();
    await connection.deleteFrom("Doctors").execute();
    return new SqlServerDoctorRepository(connection);
  },
  close: async () => {
    if (db === undefined) return;
    await db.deleteFrom("Doctors").execute();
    await db.destroy();
  },
});
