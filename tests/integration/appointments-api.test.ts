import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { sql } from "kysely";

import { newDoctor } from "../contracts/doctor-repository.contract.js";
import { request, startTestServer, type TestServer } from "../helpers/http.js";
import { integrationSkip, loadIntegrationConfig } from "../helpers/integration.js";

process.env["LOG_LEVEL"] = "error";
const { createApp } = await import("../../src/app.js");
const { createDependencies } = await import("../../src/dependencies.js");
const { createMigrator } = await import("../../src/infrastructure/database/migrator.js");
const { SqlServerAppointmentRepository } = await import("../../src/modules/appointments/appointment.sqlserver.repository.js");
type AppDependencies = import("../../src/dependencies.js").AppDependencies;

const STAFF = { "X-Dev-User-Id": "reception-1", "X-Dev-User-Roles": "staff" };
const SLOT = "2030-01-07T03:00:00.000Z"; // Monday 09:00 in Asia/Dhaka

describe("Appointments REST on SQL Server (Asia/Dhaka, VoiceAgentTest)", { skip: integrationSkip }, () => {
  let server: TestServer;
  let deps: AppDependencies;
  let origin: string;
  let doctorId: string;
  let patientId: string;

  const clean = async () => {
    await deps.database?.deleteFrom("Doctors").execute();
    await deps.database?.deleteFrom("Patients").execute();
  };
  const book = (startsAt: string, key: string) =>
    request(`${origin}/api/v1/appointments`, {
      method: "POST",
      headers: { ...STAFF, "Idempotency-Key": key },
      body: { doctorId, patientId, startsAt },
    });

  before(async () => {
    const { appConfig } = loadIntegrationConfig({ RATE_LIMIT_MAX_REQUESTS: "100000", CLINIC_TIMEZONE: "Asia/Dhaka" });
    deps = createDependencies(appConfig);
    assert.ok(deps.database !== null);
    assert.ok(deps.appointmentRepository instanceof SqlServerAppointmentRepository);
    assert.equal((await createMigrator(deps.database).migrateToLatest()).error, undefined);
    server = await startTestServer(createApp(appConfig, deps));
    origin = server.origin;
  });
  beforeEach(async () => {
    await clean();
    doctorId = (await deps.doctorRepository.create(newDoctor())).id;
    const at = "2026-12-01T00:00:00.000Z";
    patientId = (
      await deps.patientRepository.create({
        firstName: "Nadia",
        lastName: "Karim",
        dateOfBirth: "1990-01-31",
        phone: "+8801711222333",
        email: null,
        preferredLanguage: "bn",
        userId: null,
        createdAt: at,
        updatedAt: at,
      })
    ).id;
    const schedule = await request(`${origin}/api/v1/doctors/${doctorId}/availability`, {
      method: "PUT",
      headers: STAFF,
      body: { slotMinutes: 30, weeklyHours: [{ day: "monday", start: "09:00", end: "12:00" }] },
    });
    assert.equal(schedule.status, 200, schedule.text);
  });
  after(async () => {
    await server?.close();
    if (deps !== undefined) await clean();
    await deps?.database?.destroy();
  });

  it("20 parallel bookings of one slot → exactly 1 × 201 and 19 × 409 SLOT_UNAVAILABLE; one row in the table", async () => {
    const responses = await Promise.all(Array.from({ length: 20 }, (_, index) => book(SLOT, `race-${index}`)));
    const statuses = responses.map((res) => res.status);
    assert.equal(statuses.filter((status) => status === 201).length, 1, statuses.join(","));
    const conflicts = responses.filter((res) => res.status === 409);
    assert.equal(conflicts.length, 19);
    for (const conflict of conflicts) assert.equal(conflict.body.error.code, "SLOT_UNAVAILABLE");
    const rows = await deps.database!.selectFrom("Appointments").select("Id").where("DoctorId", "=", doctorId).execute();
    assert.equal(rows.length, 1);
  });

  it("the filtered unique index itself refuses a second BOOKED row for the slot, even bypassing the app (2601)", async () => {
    const created = await book(SLOT, "first");
    assert.equal(created.status, 201, created.text);
    const at = new Date("2026-12-01T00:00:00.000Z");
    const insertDirect = (status: string, key: string) =>
      deps.database!
        .insertInto("Appointments")
        .values({
          DoctorId: doctorId,
          PatientId: patientId,
          StartsAt: new Date(SLOT),
          EndsAt: new Date("2030-01-07T03:30:00.000Z"),
          Status: status,
          Reason: null,
          CreatedBy: "direct-sql",
          IdempotencyKey: key,
          RequestHash: "b".repeat(64),
          CreatedAt: at,
          UpdatedAt: at,
          CancelledAt: status === "cancelled" ? at : null,
          CancelledBy: status === "cancelled" ? "direct-sql" : null,
        })
        .execute();
    await assert.rejects(insertDirect("booked", "direct-1"), (error: unknown) => (error as { number?: number }).number === 2601);
    // A CANCELLED row for the same slot is outside the filter: allowed (history).
    await insertDirect("cancelled", "direct-2");
  });

  it("a retry with the same Idempotency-Key returns the original; cancel frees the slot for a new booking", async () => {
    const first = await book(SLOT, "retry-me");
    const retry = await book(SLOT, "retry-me");
    assert.equal(retry.status, 201);
    assert.equal(retry.headers.get("idempotent-replayed"), "true");
    assert.equal(retry.body.data.id, first.body.data.id);

    const cancel = await request(`${origin}/api/v1/appointments/${first.body.data.id}/cancel`, { method: "POST", headers: STAFF });
    assert.equal(cancel.status, 200, cancel.text);
    assert.equal((await book(SLOT, "after-cancel")).status, 201);
    const { rows } = await sql<{ booked: number; cancelled: number }>`
      SELECT SUM(CASE WHEN Status = 'booked' THEN 1 ELSE 0 END) AS booked,
             SUM(CASE WHEN Status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled
      FROM dbo.Appointments WHERE DoctorId = ${doctorId}
    `.execute(deps.database!);
    assert.deepEqual(rows[0], { booked: 1, cancelled: 1 });
  });

  it("reschedule with If-Match on SQL Server: the old slot is freed; a stale ETag → 412", async () => {
    const created = await book(SLOT, "to-move");
    const etag = created.headers.get("etag") ?? "";
    const move = (headers: Record<string, string>) =>
      request(`${origin}/api/v1/appointments/${created.body.data.id}`, {
        method: "PATCH",
        headers: { ...STAFF, ...headers },
        body: { startsAt: "2030-01-07T05:00:00.000Z" },
      });
    const moved = await move({ "If-Match": etag });
    assert.equal(moved.status, 200, moved.text);
    assert.equal((await move({ "If-Match": etag })).status, 412);
    assert.equal((await book(SLOT, "old-slot")).status, 201);
  });

  it("10 parallel requests with ONE Idempotency-Key → all 201 (1 booked + 9 replays), never 409; one row", async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => book(SLOT, "parallel-retry-key")));
    assert.deepEqual(
      results.map((res) => res.status),
      Array.from({ length: 10 }, () => 201),
      results.map((res) => res.text).join(" | "),
    );
    assert.equal(new Set(results.map((res) => res.body.data.id)).size, 1);
    assert.equal(results.filter((res) => res.headers.get("idempotent-replayed") === "true").length, 9);
    const rows = await deps.database?.selectFrom("Appointments").select("Id").where("DoctorId", "=", doctorId).execute();
    assert.equal(rows?.length, 1);
  });
});
