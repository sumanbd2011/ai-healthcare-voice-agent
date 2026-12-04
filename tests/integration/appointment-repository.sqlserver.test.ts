import assert from "node:assert/strict";

import type { Kysely } from "kysely";

import { describeAppointmentRepositoryContract } from "../contracts/appointment-repository.contract.js";
import { integrationSkip, loadIntegrationConfig } from "../helpers/integration.js";

process.env["LOG_LEVEL"] = "error";
const { createDatabase } = await import("../../src/infrastructure/database/database.js");
const { createMigrator } = await import("../../src/infrastructure/database/migrator.js");
const { SqlServerDoctorRepository } = await import("../../src/modules/doctors/doctor.sqlserver.repository.js");
const { SqlServerPatientRepository } = await import("../../src/modules/patients/patient.sqlserver.repository.js");
const { SqlServerAppointmentRepository } = await import("../../src/modules/appointments/appointment.sqlserver.repository.js");
type Database = import("../../src/infrastructure/database/database.types.js").Database;

let db: Kysely<Database> | undefined;

/** Deleting doctors and patients cascades to their appointments. */
async function clean(connection: Kysely<Database>): Promise<void> {
  await connection.deleteFrom("Doctors").execute();
  await connection.deleteFrom("Patients").execute();
}

describeAppointmentRepositoryContract("SQL Server (VoiceAgentTest)", {
  skip: integrationSkip,
  create: async () => {
    if (db === undefined) {
      db = createDatabase(loadIntegrationConfig().settings);
      const { error } = await createMigrator(db).migrateToLatest();
      assert.equal(error, undefined);
    }
    await clean(db);
    return {
      doctors: new SqlServerDoctorRepository(db),
      patients: new SqlServerPatientRepository(db),
      appointments: new SqlServerAppointmentRepository(db),
    };
  },
  close: async () => {
    if (db === undefined) return;
    await clean(db);
    await db.destroy();
  },
});
