/**
 * Phase 6.2 on SQL Server: the receptionist tools book, repeat, reschedule and cancel through the
 * real repositories, as the call's own principal (`voice-agent:<callId>` must fit CreatedBy /
 * CancelledBy, the derived key must fit IdempotencyKey). All data is fictional.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import type { Kysely } from "kysely";

import { integrationSkip, loadIntegrationConfig } from "../helpers/integration.js";
import { newDoctor } from "../contracts/doctor-repository.contract.js";

process.env["LOG_LEVEL"] = "error";
const { createDatabase } = await import("../../src/infrastructure/database/database.js");
const { createMigrator } = await import("../../src/infrastructure/database/migrator.js");
const { SqlServerDoctorRepository } = await import("../../src/modules/doctors/doctor.sqlserver.repository.js");
const { SqlServerPatientRepository } = await import("../../src/modules/patients/patient.sqlserver.repository.js");
const { SqlServerAvailabilityRepository } = await import("../../src/modules/availability/availability.sqlserver.repository.js");
const { SqlServerAppointmentRepository } = await import("../../src/modules/appointments/appointment.sqlserver.repository.js");
const { CallSession } = await import("../../src/modules/conversation/receptionist/call-session.js");
const { createReceptionistToolDeps } = await import("../../src/modules/conversation/receptionist/receptionist.factory.js");
const { createReceptionistTools } = await import("../../src/modules/conversation/receptionist/receptionist-tools.js");
type Database = import("../../src/infrastructure/database/database.types.js").Database;

/** Monday 7 January 2030, 09:00 in Dhaka. */
const NOW = new Date("2030-01-07T03:00:00.000Z");
const AT = "2029-12-01T08:00:00.000Z";
const CALLER_PHONE = "+15550100142";

describe("Receptionist tools on SQL Server (VoiceAgentTest)", { skip: integrationSkip }, () => {
  let db: Kysely<Database>;

  const clean = async () => {
    await db.deleteFrom("Doctors").execute(); // cascades schedules + appointments
    await db.deleteFrom("Patients").execute();
  };

  before(async () => {
    db = createDatabase(loadIntegrationConfig().settings);
    const { error } = await createMigrator(db).migrateToLatest();
    assert.equal(error, undefined);
    await clean();
  });

  after(async () => {
    await clean();
    await db.destroy();
  });

  it("verify → book (twice = once) → reschedule → cancel, recorded as the call's principal", async () => {
    const doctorRepository = new SqlServerDoctorRepository(db);
    const patientRepository = new SqlServerPatientRepository(db);
    const availabilityRepository = new SqlServerAvailabilityRepository(db);
    const appointmentRepository = new SqlServerAppointmentRepository(db);
    const doctor = await doctorRepository.create(newDoctor({ firstName: "Nadia", lastName: "Hossain" }));
    await availabilityRepository.saveSchedule(doctor.id, { slotMinutes: 30, weeklyHours: [{ day: "tuesday", start: "09:00", end: "13:00" }], updatedAt: AT });
    const patient = await patientRepository.create({
      firstName: "Ana",
      lastName: "Rivera",
      dateOfBirth: "1985-03-05",
      phone: CALLER_PHONE,
      email: null,
      preferredLanguage: "en",
      userId: null,
      createdAt: AT,
      updatedAt: AT,
    });

    const deps = createReceptionistToolDeps(
      { clinic: { timeZone: "Asia/Dhaka" }, agent: { clinicName: "Riverside Clinic", llm: { provider: "simulated", language: "en", maxOutputTokens: 256, maxToolRounds: 4, turnTimeoutMs: 20_000 } } },
      { doctorRepository, availabilityRepository, appointmentRepository, patientRepository },
      () => NOW,
    );
    const session = new CallSession({ callId: "C0000000-0000-4000-8000-0000000006A2", callerPhone: CALLER_PHONE, now: () => NOW });
    const tools = createReceptionistTools(deps, session);
    const run = async (name: string, args: unknown = {}) => {
      const outcome = await tools.run({ id: "t", name, arguments: args }, { callId: session.callId, signal: new AbortController().signal });
      assert.equal(outcome.ok, true, outcome.content);
      return JSON.parse(outcome.content) as Record<string, unknown>;
    };

    assert.deepEqual(await run("verify_identity", { fullName: "ana rivera", dateOfBirth: "1985-03-05" }), { verified: true });
    const booked = await run("book_appointment", { doctorId: doctor.id.toUpperCase(), startsAt: "2030-01-08T10:00:00+06:00", reason: "Check-up" });
    const again = await run("book_appointment", { doctorId: doctor.id, startsAt: "2030-01-08T04:00:00.000Z", reason: "Check-up" });
    assert.equal(again.appointmentId, booked.appointmentId);
    assert.equal(again.alreadyBookedInThisCall, true);

    const stored = await appointmentRepository.findById(String(booked.appointmentId));
    assert.equal(stored?.patientId, patient.id);
    assert.equal(stored?.createdBy, "voice-agent:c0000000-0000-4000-8000-0000000006a2");
    assert.match(stored?.idempotencyKey ?? "", /^agent-[0-9a-f]{40}$/);

    assert.equal((await run("reschedule_appointment", { appointmentId: booked.appointmentId, startsAt: "2030-01-08T05:30:00.000Z" })).when, "Tuesday 8 January at 11:30");
    assert.equal((await run("cancel_appointment", { appointmentId: booked.appointmentId })).cancelled, true);
    const cancelled = await appointmentRepository.findById(String(booked.appointmentId));
    assert.equal(cancelled?.status, "cancelled");
    assert.equal(cancelled?.cancelledBy, session.actor.id);
    assert.deepEqual(await run("list_my_appointments"), { appointments: [], moreAppointments: false });
  });
});
