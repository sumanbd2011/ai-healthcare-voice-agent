import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { newDoctor } from "../contracts/doctor-repository.contract.js";
import { request, startTestServer, type TestServer } from "../helpers/http.js";
import { integrationSkip, loadIntegrationConfig } from "../helpers/integration.js";

process.env["LOG_LEVEL"] = "error";
const { createApp } = await import("../../src/app.js");
const { createDependencies } = await import("../../src/dependencies.js");
const { createMigrator } = await import("../../src/infrastructure/database/migrator.js");
type AppDependencies = import("../../src/dependencies.js").AppDependencies;

const ZONE = "America/New_York";
const as = (id: string, roles: string) => ({ "X-Dev-User-Id": id, "X-Dev-User-Roles": roles });
const STAFF = as("reception-1", "staff");
const PATIENT_USER = "pt-dashboard";
const MONDAY = "2030-03-11"; // -04:00: 09:00 local = 13:00Z

describe("GET /me and /dashboard/summary on SQL Server (America/New_York, VoiceAgentTest)", { skip: integrationSkip }, () => {
  let server: TestServer;
  let deps: AppDependencies;
  let origin: string;
  let ana: string;
  let ben: string;
  let patientId: string;

  const url = (path: string) => `${origin}/api/v1${path}`;
  const clean = async () => {
    await deps.database?.deleteFrom("Doctors").execute();
    await deps.database?.deleteFrom("Patients").execute();
  };
  const book = async (doctorId: string, startsAt: string, key: string) => {
    const res = await request(url("/appointments"), {
      method: "POST",
      headers: { ...STAFF, "Idempotency-Key": key },
      body: { doctorId, patientId, startsAt },
    });
    assert.equal(res.status, 201, res.text);
    return res.body.data.id as string;
  };

  before(async () => {
    const { appConfig } = loadIntegrationConfig({ RATE_LIMIT_MAX_REQUESTS: "100000", CLINIC_TIMEZONE: ZONE });
    deps = createDependencies(appConfig);
    assert.ok(deps.database !== null);
    assert.equal((await createMigrator(deps.database).migrateToLatest()).error, undefined);
    server = await startTestServer(createApp(appConfig, deps));
    origin = server.origin;
  });
  beforeEach(async () => {
    await clean();
    ana = (await deps.doctorRepository.create(newDoctor({ firstName: "Ana", lastName: "Zamora" }))).id;
    ben = (await deps.doctorRepository.create(newDoctor({ firstName: "Ben", lastName: "Adams" }))).id;
    const created = "2026-12-01T00:00:00.000Z";
    patientId = (
      await deps.patientRepository.create({
        firstName: "Nadia",
        lastName: "Karim",
        dateOfBirth: "1990-01-31",
        phone: "+15550100999",
        email: null,
        preferredLanguage: "en",
        userId: PATIENT_USER,
        createdAt: created,
        updatedAt: created,
      })
    ).id;
    for (const [doctorId, start, end] of [
      [ana, "09:00", "12:00"],
      [ben, "13:00", "15:00"],
    ] as const) {
      const res = await request(url(`/doctors/${doctorId}/availability`), {
        method: "PUT",
        headers: STAFF,
        body: { slotMinutes: 30, weeklyHours: [{ day: "monday", start, end }] },
      });
      assert.equal(res.status, 200, res.text);
    }
  });
  after(async () => {
    await server?.close();
    if (deps !== undefined) await clean();
    await deps?.database?.destroy();
  });

  it("GET /me links the patient and doctor records (doctor ID in any letter case)", async () => {
    const patient = await request(url("/me"), { headers: as(PATIENT_USER, "patient") });
    assert.equal(patient.status, 200, patient.text);
    assert.equal(patient.body.data.patientId, patientId);
    const doctor = await request(url("/me"), { headers: as(ana.toUpperCase(), "doctor") });
    assert.equal(doctor.body.data.doctorId, ana);
    assert.equal(doctor.body.data.timeZone, ZONE);
  });

  it("clinic and doctor scope give the same numbers as in memory", async () => {
    await book(ana, `${MONDAY}T13:00:00.000Z`, "dash-1");
    const cancelled = await book(ana, `${MONDAY}T13:30:00.000Z`, "dash-2");
    await book(ben, `${MONDAY}T18:00:00.000Z`, "dash-3");
    assert.equal((await request(url(`/appointments/${cancelled}/cancel`), { method: "POST", headers: STAFF })).status, 200);

    const clinic = await request(url(`/dashboard/summary?date=${MONDAY}`), { headers: STAFF });
    assert.equal(clinic.status, 200, clinic.text);
    const data = clinic.body.data;
    assert.equal(data.startsAt, "2030-03-11T04:00:00.000Z");
    assert.equal(data.endsAt, "2030-03-12T04:00:00.000Z");
    assert.deepEqual(data.appointments, { total: 3, booked: 2, cancelled: 1 });
    assert.deepEqual(
      data.nextAppointments.map((item: { startsAt: string }) => item.startsAt),
      [`${MONDAY}T13:00:00.000Z`, `${MONDAY}T18:00:00.000Z`],
    );
    assert.deepEqual(
      data.doctorsWorkingToday.map((doctor: { lastName: string; bookedCount: number }) => [doctor.lastName, doctor.bookedCount]),
      [
        ["Adams", 1],
        ["Zamora", 1],
      ],
    );

    const own = await request(url(`/dashboard/summary?date=${MONDAY}`), { headers: as(ben, "doctor") });
    assert.equal(own.body.data.scope, "doctor");
    assert.deepEqual(own.body.data.appointments, { total: 1, booked: 1, cancelled: 0 });
    assert.deepEqual(
      own.body.data.doctorsWorkingToday.map((doctor: { doctorId: string }) => doctor.doctorId),
      [ben],
    );

    const notADoctorRecord = await request(url(`/dashboard/summary?date=${MONDAY}`), { headers: as("no-guid-user", "doctor") });
    assert.equal(notADoctorRecord.status, 200, "a non-GUID user ID never reaches SQL as a uniqueidentifier");
    assert.deepEqual(notADoctorRecord.body.data.appointments, { total: 0, booked: 0, cancelled: 0 });
  });
});
