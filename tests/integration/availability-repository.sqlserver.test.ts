import assert from "node:assert/strict";

import type { Kysely } from "kysely";

import { describeAvailabilityRepositoryContract } from "../contracts/availability-repository.contract.js";
import { integrationSkip, loadIntegrationConfig } from "../helpers/integration.js";

process.env["LOG_LEVEL"] = "error";
const { createDatabase } = await import("../../src/infrastructure/database/database.js");
const { createMigrator } = await import("../../src/infrastructure/database/migrator.js");
const { SqlServerDoctorRepository } = await import("../../src/modules/doctors/doctor.sqlserver.repository.js");
const { SqlServerAvailabilityRepository } = await import("../../src/modules/availability/availability.sqlserver.repository.js");
type Database = import("../../src/infrastructure/database/database.types.js").Database;

let db: Kysely<Database> | undefined;

/** Deleting the doctors cascades to DoctorSchedules, DoctorWeeklyHours and DoctorTimeOff. */
async function emptyDatabase(): Promise<Kysely<Database>> {
  if (db === undefined) {
    db = createDatabase(loadIntegrationConfig().settings);
    const { error } = await createMigrator(db).migrateToLatest();
    assert.equal(error, undefined);
  }
  await db.deleteFrom("Doctors").execute();
  return db;
}

describeAvailabilityRepositoryContract("SQL Server (VoiceAgentTest)", {
  skip: integrationSkip,
  create: async () => {
    const connection = await emptyDatabase();
    return { doctors: new SqlServerDoctorRepository(connection), availability: new SqlServerAvailabilityRepository(connection) };
  },
  close: async () => {
    if (db === undefined) return;
    await db.deleteFrom("Doctors").execute();
    await db.destroy();
  },
});
