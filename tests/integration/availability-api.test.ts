import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { newDoctor } from "../contracts/doctor-repository.contract.js";
import { request, startTestServer, type TestServer } from "../helpers/http.js";
import { integrationSkip, loadIntegrationConfig } from "../helpers/integration.js";

process.env["LOG_LEVEL"] = "error";
const { createApp } = await import("../../src/app.js");
const { createDependencies } = await import("../../src/dependencies.js");
const { createMigrator } = await import("../../src/infrastructure/database/migrator.js");
const { SqlServerAvailabilityRepository } = await import("../../src/modules/availability/availability.sqlserver.repository.js");
type AppDependencies = import("../../src/dependencies.js").AppDependencies;

const STAFF = { "X-Dev-User-Id": "reception-1", "X-Dev-User-Roles": "staff" };

describe("Availability REST on SQL Server (America/New_York, VoiceAgentTest)", { skip: integrationSkip }, () => {
  let server: TestServer;
  let deps: AppDependencies;
  let origin: string;
  let doctorId: string;

  before(async () => {
    const { appConfig } = loadIntegrationConfig({ RATE_LIMIT_MAX_REQUESTS: "100000", CLINIC_TIMEZONE: "America/New_York" });
    deps = createDependencies(appConfig);
    assert.ok(deps.database !== null);
    assert.ok(deps.availabilityRepository instanceof SqlServerAvailabilityRepository);
    assert.equal((await createMigrator(deps.database).migrateToLatest()).error, undefined);
    server = await startTestServer(createApp(appConfig, deps));
    origin = server.origin;
  });
  beforeEach(async () => {
    // Cascades to the schedule, weekly hours and time-off tables.
    await deps.database?.deleteFrom("Doctors").execute();
    doctorId = (await deps.doctorRepository.create(newDoctor())).id;
  });
  after(async () => {
    await server?.close();
    await deps?.database?.deleteFrom("Doctors").execute();
    await deps?.database?.destroy();
  });

  it("stores local TIME rules and UTC time-off; intervals across fall-back keep 09:00 local", async () => {
    const put = await request(`${origin}/api/v1/doctors/${doctorId}/availability`, {
      method: "PUT",
      headers: STAFF,
      body: { slotMinutes: 20, weeklyHours: [{ day: "monday", start: "09:00", end: "17:00" }] },
    });
    assert.equal(put.status, 200, put.text);
    const etag = put.headers.get("etag");
    assert.match(etag ?? "", /^"[0-9A-F]{16}"$/);

    // What SQL Server actually holds: local wall-clock TIME values, not UTC.
    const hours = await deps.database!.selectFrom("DoctorWeeklyHours").selectAll().where("DoctorId", "=", doctorId).execute();
    assert.deepEqual(
      hours.map((row) => [row.DayOfWeek, row.StartTime.toISOString().slice(11, 16), row.EndTime.toISOString().slice(11, 16)]),
      [[1, "09:00", "17:00"]],
    );

    const off = await request(`${origin}/api/v1/doctors/${doctorId}/time-off`, {
      method: "POST",
      headers: STAFF,
      body: { startsAt: "2030-11-04T12:00:00-05:00", endsAt: "2030-11-04T13:00:00-05:00", reason: "Training" },
    });
    assert.equal(off.status, 201, off.text);
    const stored = await deps.database!.selectFrom("DoctorTimeOff").select(["StartsAt", "EndsAt"]).execute();
    assert.deepEqual(
      stored.map((row) => [row.StartsAt.toISOString(), row.EndsAt.toISOString()]),
      [["2030-11-04T17:00:00.000Z", "2030-11-04T18:00:00.000Z"]],
    );

    // New York falls back on Sun 2030-11-03: Monday before is EDT (-4), Monday after is EST (-5).
    const res = await request(`${origin}/api/v1/doctors/${doctorId}/availability/intervals?from=2030-10-28&days=8`, { headers: STAFF });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(
      res.body.data.workingIntervals.map((interval: { startsAt: string; localStartsAt: string }) => [interval.startsAt, interval.localStartsAt]),
      [
        ["2030-10-28T13:00:00.000Z", "2030-10-28T09:00:00-04:00"],
        ["2030-11-04T14:00:00.000Z", "2030-11-04T09:00:00-05:00"],
        ["2030-11-04T18:00:00.000Z", "2030-11-04T13:00:00-05:00"],
      ],
    );

    const stale = await request(`${origin}/api/v1/doctors/${doctorId}/availability`, {
      method: "PUT",
      headers: { ...STAFF, "If-Match": '"0000000000000001"' },
      body: { slotMinutes: 30, weeklyHours: [] },
    });
    assert.equal(stale.status, 412);
    const current = await request(`${origin}/api/v1/doctors/${doctorId}/availability`, {
      method: "PUT",
      headers: { ...STAFF, "If-Match": etag ?? "" },
      body: { slotMinutes: 30, weeklyHours: [] },
    });
    assert.equal(current.status, 200, current.text);
  });

  it("10 parallel overlapping time-off requests → 1 × 201 and 9 × 409 with the winner's id", async () => {
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        request(`${origin}/api/v1/doctors/${doctorId}/time-off`, {
          method: "POST",
          headers: STAFF,
          // Different starts, one end: every pair overlaps.
          body: { startsAt: `2030-12-${String(index + 1).padStart(2, "0")}T00:00:00Z`, endsAt: "2030-12-20T00:00:00Z" },
        }),
      ),
    );
    const created = responses.filter((res) => res.status === 201);
    const conflicts = responses.filter((res) => res.status === 409);
    assert.equal(created.length, 1, responses.map((res) => res.status).join(","));
    assert.equal(conflicts.length, 9);
    for (const conflict of conflicts) assert.equal(conflict.body.error.details.conflictingTimeOffId, created[0]?.body.data.id);
  });

  it("deleting the doctor cascades: availability is gone", async () => {
    await request(`${origin}/api/v1/doctors/${doctorId}/availability`, {
      method: "PUT",
      headers: STAFF,
      body: { slotMinutes: 15, weeklyHours: [{ day: "friday", start: "08:00", end: "12:00" }] },
    });
    const admin = { "X-Dev-User-Id": "admin-1", "X-Dev-User-Roles": "admin" };
    assert.equal((await request(`${origin}/api/v1/doctors/${doctorId}`, { method: "DELETE", headers: admin })).status, 204);
    assert.equal((await deps.database!.selectFrom("DoctorWeeklyHours").selectAll().execute()).length, 0);
    assert.equal((await deps.database!.selectFrom("DoctorSchedules").selectAll().execute()).length, 0);
  });
});
