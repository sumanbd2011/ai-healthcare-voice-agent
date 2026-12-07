import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";

import { newDoctor } from "../contracts/doctor-repository.contract.js";
import { request, startTestServer, type TestServer } from "../helpers/http.js";

process.env["LOG_LEVEL"] = "error";
const { createApp } = await import("../../src/app.js");
const { loadConfig } = await import("../../src/config/index.js");
const { createDependencies } = await import("../../src/dependencies.js");
type AppDependencies = import("../../src/dependencies.js").AppDependencies;

// A zone WITH daylight saving time, so the API tests cross real DST changes.
const config = loadConfig({
  NODE_ENV: "development",
  LOG_LEVEL: "error",
  RATE_LIMIT_MAX_REQUESTS: "100000",
  CLINIC_TIMEZONE: "America/New_York",
});

const as = (id: string, roles: string) => ({ "X-Dev-User-Id": id, "X-Dev-User-Roles": roles });
const STAFF = as("reception-1", "staff");
const ADMIN = as("admin-1", "admin");
const PATIENT = as("pt-1", "patient");
const MISSING_ID = "6f1d3c8e-2b7a-4c1e-9f00-000000000000";

const WEEKDAYS = {
  slotMinutes: 30,
  weeklyHours: [
    { day: "monday", start: "09:00", end: "12:00" },
    { day: "monday", start: "13:00", end: "17:00" },
    { day: "tuesday", start: "09:00", end: "17:00" },
  ],
};

describe("Availability API (in memory, America/New_York)", () => {
  let server: TestServer;
  let deps: AppDependencies;
  let origin: string;
  let doctorId: string;
  let ownDoctor: Record<string, string>;

  const url = (path: string) => `${origin}/api/v1${path}`;
  const putSchedule = (body: unknown, headers: Record<string, string> = STAFF, id = doctorId) =>
    request(url(`/doctors/${id}/availability`), { method: "PUT", headers, body });
  const addTimeOff = (body: unknown, headers: Record<string, string> = STAFF, id = doctorId) =>
    request(url(`/doctors/${id}/time-off`), { method: "POST", headers, body });

  beforeEach(async () => {
    await server?.close();
    deps = createDependencies(config);
    server = await startTestServer(createApp(config, deps));
    origin = server.origin;
    doctorId = (await deps.doctorRepository.create(newDoctor())).id;
    ownDoctor = as(doctorId, "doctor");
  });
  after(() => server.close());

  it("GET /settings/clinic: zone, now, local now with offset, today", async () => {
    const res = await request(url("/settings/clinic"), { headers: PATIENT });
    assert.equal(res.status, 200, res.text);
    const settings = res.body.data;
    assert.equal(settings.timeZone, "America/New_York");
    assert.match(settings.utcOffset, /^-0[45]:00$/);
    assert.ok(settings.localNow.endsWith(settings.utcOffset));
    assert.ok(Math.abs(Date.parse(settings.now) - Date.now()) < 60_000);
    const expectedToday = Temporal.Now.zonedDateTimeISO("America/New_York").toPlainDate().toString();
    assert.equal(settings.today, expectedToday);
    assert.equal((await request(url("/settings/clinic"))).status, 401);
    assert.equal((await request(url("/settings/clinic"), { method: "POST", headers: ADMIN })).status, 405);
  });

  it("a doctor without a saved schedule: defaults, no ETag; unknown doctor → 404", async () => {
    const res = await request(url(`/doctors/${doctorId}/availability`), { headers: PATIENT });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.body.data, {
      doctorId,
      timeZone: "America/New_York",
      slotMinutes: 15,
      weeklyHours: [],
      version: null,
      updatedAt: null,
    });
    assert.ok(!(res.headers.get("etag") ?? "").startsWith('"'), "no strong ETag before a save");
    assert.equal((await request(url(`/doctors/${MISSING_ID}/availability`), { headers: PATIENT })).status, 404);
    assert.equal((await request(url("/doctors/not-a-guid/availability"), { headers: PATIENT })).status, 422);
  });

  it("PUT saves the weekly schedule (sorted) with an ETag; If-Match: stale → 412, current → 200", async () => {
    const saved = await putSchedule({ ...WEEKDAYS, weeklyHours: [...WEEKDAYS.weeklyHours].reverse() });
    assert.equal(saved.status, 200, saved.text);
    const etag = saved.headers.get("etag");
    assert.match(etag ?? "", /^"[0-9A-F]{16}"$/);
    assert.deepEqual(saved.body.data.weeklyHours, WEEKDAYS.weeklyHours);
    assert.equal(saved.body.data.slotMinutes, 30);
    assert.equal(`"${saved.body.data.version}"`, etag);

    const read = await request(url(`/doctors/${doctorId}/availability`), { headers: PATIENT });
    assert.equal(read.headers.get("etag"), etag);

    const updated = await putSchedule({ ...WEEKDAYS, slotMinutes: 15 }, { ...STAFF, "If-Match": etag ?? "" });
    assert.equal(updated.status, 200, updated.text);
    const stale = await putSchedule({ ...WEEKDAYS, slotMinutes: 60 }, { ...STAFF, "If-Match": etag ?? "" });
    assert.equal(stale.status, 412);
    assert.equal(stale.body.error.code, "PRECONDITION_FAILED");
    assert.equal((await request(url(`/doctors/${doctorId}/availability`), { headers: PATIENT })).body.data.slotMinutes, 15);
  });

  it("If-Match: * needs an existing schedule (412 before the first save)", async () => {
    assert.equal((await putSchedule(WEEKDAYS, { ...STAFF, "If-Match": "*" })).status, 412);
    assert.equal((await putSchedule(WEEKDAYS)).status, 200);
    assert.equal((await putSchedule(WEEKDAYS, { ...STAFF, "If-Match": "*" })).status, 200);
  });

  it("If-None-Match: * creates the FIRST schedule only once: the second creator gets 412 and nothing is overwritten", async () => {
    const first = await putSchedule(WEEKDAYS, { ...STAFF, "If-None-Match": "*" });
    assert.equal(first.status, 200, first.text);
    assert.match(first.headers.get("etag") ?? "", /^"[0-9A-F]{16}"$/);

    const second = await putSchedule({ ...WEEKDAYS, slotMinutes: 60 }, { ...STAFF, "If-None-Match": "*" });
    assert.equal(second.status, 412);
    assert.equal(second.body.error.code, "PRECONDITION_FAILED");
    assert.equal((await request(url(`/doctors/${doctorId}/availability`), { headers: PATIENT })).body.data.slotMinutes, 30);
  });

  it("parallel first saves with If-None-Match: * → exactly one 200, the rest 412", async () => {
    const results = await Promise.all(
      [15, 30, 60, 15, 30].map((slotMinutes) => putSchedule({ ...WEEKDAYS, slotMinutes }, { ...STAFF, "If-None-Match": "*" })),
    );
    assert.deepEqual(results.map((res) => res.status).sort(), [200, 412, 412, 412, 412]);
    const winner = results.find((res) => res.status === 200);
    const read = await request(url(`/doctors/${doctorId}/availability`), { headers: PATIENT });
    assert.equal(read.body.data.slotMinutes, winner?.body.data.slotMinutes);
  });

  it("If-None-Match accepts only *; If-Match together with If-None-Match is a 400", async () => {
    const tagged = await putSchedule(WEEKDAYS, { ...STAFF, "If-None-Match": '"0000000000000001"' });
    assert.equal(tagged.status, 400);
    assert.equal(tagged.body.error.code, "BAD_REQUEST");
    const both = await putSchedule(WEEKDAYS, { ...STAFF, "If-None-Match": "*", "If-Match": "*" });
    assert.equal(both.status, 400);
    assert.equal((await request(url(`/doctors/${doctorId}/availability`), { headers: PATIENT })).body.data.version, null, "nothing saved");
  });

  it("validates the schedule: HH:MM on 5 minutes, end after start, one slot long, no same-day overlap, allowed slot lengths", async () => {
    const issuesOf = async (body: unknown) => {
      const res = await putSchedule(body);
      assert.equal(res.status, 422, res.text);
      return res.body.error.details.issues.map((issue: { field: string; message: string }) => `${issue.field}: ${issue.message}`);
    };
    const slot = await issuesOf({ slotMinutes: 25, weeklyHours: [] });
    assert.equal(slot.length, 1);
    assert.ok(slot[0].startsWith("slotMinutes: "));
    const bad = await issuesOf({
      slotMinutes: 30,
      weeklyHours: [
        { day: "monday", start: "9:00", end: "17:00" },
        { day: "monday", start: "09:02", end: "17:00" },
        { day: "tuesday", start: "17:00", end: "09:00" },
        { day: "tuesday", start: "10:00", end: "10:15" },
        { day: "friday", start: "09:00", end: "13:00" },
        { day: "friday", start: "12:00", end: "15:00" },
      ],
    });
    assert.ok(bad.some((line: string) => line.startsWith("weeklyHours.0.start: time must be HH:MM")));
    assert.ok(bad.some((line: string) => line === "weeklyHours.1.start: time must be on a 5-minute boundary"));
    assert.ok(bad.some((line: string) => line === "weeklyHours.2.end: end must be after start (no overnight intervals)"));
    assert.ok(bad.some((line: string) => line === "weeklyHours.3: interval must be at least one slot (30 min) long"));
    assert.ok(bad.some((line: string) => line === "weeklyHours.5: overlaps another friday interval"));
    assert.equal((await putSchedule({ ...WEEKDAYS, extra: true })).status, 422);
    // Touching intervals are fine.
    const touching = await putSchedule({
      slotMinutes: 30,
      weeklyHours: [
        { day: "friday", start: "09:00", end: "12:00" },
        { day: "friday", start: "12:00", end: "15:00" },
      ],
    });
    assert.equal(touching.status, 200, touching.text);
  });

  it("who may write: staff, admin, the doctor themself; not another doctor or a patient (reads: any role)", async () => {
    assert.equal((await putSchedule(WEEKDAYS, ownDoctor)).status, 200);
    assert.equal((await putSchedule(WEEKDAYS, ADMIN)).status, 200);
    assert.equal((await putSchedule(WEEKDAYS, as(MISSING_ID, "doctor"))).status, 403);
    assert.equal((await putSchedule(WEEKDAYS, PATIENT)).status, 403);
    assert.equal((await putSchedule(WEEKDAYS, {})).status, 401);
    assert.equal((await addTimeOff({ startsAt: "2030-01-01T09:00:00Z", endsAt: "2030-01-01T10:00:00Z" }, PATIENT)).status, 403);
    assert.equal((await putSchedule(WEEKDAYS, STAFF, MISSING_ID)).status, 404);
    // Doctor routes are untouched by the availability router.
    assert.equal((await request(url(`/doctors/${doctorId}`), { headers: PATIENT })).status, 200);
    assert.equal((await request(url(`/doctors/${doctorId}/availability`), { method: "DELETE", headers: ADMIN })).status, 405);
  });

  it("intervals across spring-forward: local 09:00 stays 09:00, UTC shifts 14:00 → 13:00; time-off is cut out", async () => {
    assert.equal((await putSchedule(WEEKDAYS)).status, 200);
    // Mon 2030-03-11 is the day after New York's 2030 spring-forward (Sun 2030-03-10).
    const off = await addTimeOff({ startsAt: "2030-03-11T10:00:00-04:00", endsAt: "2030-03-11T11:00:00-04:00", reason: "Dentist" });
    assert.equal(off.status, 201, off.text);

    const res = await request(url(`/doctors/${doctorId}/availability/intervals?from=2030-03-04&days=8`), { headers: STAFF });
    assert.equal(res.status, 200, res.text);
    const body = res.body.data;
    assert.equal(body.from, "2030-03-04");
    assert.equal(body.slotMinutes, 30);
    assert.deepEqual(
      body.workingIntervals.map((interval: { localStartsAt: string; localEndsAt: string; startsAt: string }) => [
        interval.localStartsAt,
        interval.localEndsAt,
        interval.startsAt,
      ]),
      [
        ["2030-03-04T09:00:00-05:00", "2030-03-04T12:00:00-05:00", "2030-03-04T14:00:00.000Z"],
        ["2030-03-04T13:00:00-05:00", "2030-03-04T17:00:00-05:00", "2030-03-04T18:00:00.000Z"],
        ["2030-03-05T09:00:00-05:00", "2030-03-05T17:00:00-05:00", "2030-03-05T14:00:00.000Z"],
        ["2030-03-11T09:00:00-04:00", "2030-03-11T10:00:00-04:00", "2030-03-11T13:00:00.000Z"],
        ["2030-03-11T11:00:00-04:00", "2030-03-11T12:00:00-04:00", "2030-03-11T15:00:00.000Z"],
        ["2030-03-11T13:00:00-04:00", "2030-03-11T17:00:00-04:00", "2030-03-11T17:00:00.000Z"],
      ],
    );
    assert.deepEqual(
      body.timeOff.map((entry: { startsAt: string; localStartsAt: string; reason: string | null }) => [entry.startsAt, entry.localStartsAt, entry.reason]),
      [["2030-03-11T14:00:00.000Z", "2030-03-11T10:00:00-04:00", "Dentist"]],
    );
  });

  it("time-off reasons are private: hidden from patients and other doctors", async () => {
    await addTimeOff({ startsAt: "2030-06-03T09:00:00-04:00", endsAt: "2030-06-03T17:00:00-04:00", reason: "Medical leave" });
    const view = async (headers: Record<string, string>) =>
      (await request(url(`/doctors/${doctorId}/availability/intervals?from=2030-06-03&days=1`), { headers })).body.data.timeOff[0].reason;
    assert.equal(await view(PATIENT), null);
    assert.equal(await view(as(MISSING_ID, "doctor")), null);
    assert.equal(await view(ownDoctor), "Medical leave");
    assert.equal(await view(STAFF), "Medical leave");
  });

  it("time-off: 201 + Location, offsets normalized to UTC; overlap → 409 with the conflicting id; delete → 204 then 404", async () => {
    const created = await addTimeOff({ startsAt: "2030-01-07T09:00:00+06:00", endsAt: "2030-01-07T12:00:00+06:00" }, ownDoctor);
    assert.equal(created.status, 201, created.text);
    const entry = created.body.data;
    assert.equal(created.headers.get("location"), `/api/v1/doctors/${doctorId}/time-off/${entry.id}`);
    assert.equal(entry.startsAt, "2030-01-07T03:00:00.000Z");
    assert.equal(entry.localStartsAt, "2030-01-06T22:00:00-05:00");
    assert.equal(entry.reason, null);

    const overlap = await addTimeOff({ startsAt: "2030-01-07T05:00:00Z", endsAt: "2030-01-07T07:00:00Z" });
    assert.equal(overlap.status, 409);
    assert.equal(overlap.body.error.details.conflictingTimeOffId, entry.id);
    assert.equal((await addTimeOff({ startsAt: "2030-01-07T06:00:00Z", endsAt: "2030-01-07T07:00:00Z" })).status, 201, "touching is fine");

    const remove = (headers: Record<string, string>) =>
      request(url(`/doctors/${doctorId}/time-off/${entry.id}`), { method: "DELETE", headers });
    assert.equal((await remove(PATIENT)).status, 403);
    assert.equal((await remove(STAFF)).status, 204);
    assert.equal((await remove(STAFF)).status, 404);
  });

  it("validates time-off: an offset is required, end after start, at most 366 days, and must end in the future", async () => {
    const status = async (body: unknown) => (await addTimeOff(body)).status;
    assert.equal(await status({ startsAt: "2030-01-07T09:00:00", endsAt: "2030-01-07T12:00:00" }), 422, "no offset = ambiguous");
    assert.equal(await status({ startsAt: "2030-01-07T12:00:00Z", endsAt: "2030-01-07T09:00:00Z" }), 422);
    assert.equal(await status({ startsAt: "2030-01-07T12:00:00Z", endsAt: "2030-01-07T12:00:00Z" }), 422);
    assert.equal(await status({ startsAt: "2030-01-01T00:00:00Z", endsAt: "2031-01-03T00:00:00Z" }), 422);
    assert.equal(await status({ startsAt: "2020-01-01T00:00:00Z", endsAt: "2020-01-02T00:00:00Z" }), 422);
    assert.equal(await status({ startsAt: "2030-01-07T09:00:00Z", endsAt: "2030-01-07T12:00:00Z", reason: "x".repeat(201) }), 422);
    assert.equal(await status({ startsAt: "2030-01-07T09:00:00Z", endsAt: "2030-01-07T12:00:00Z", createdBy: "someone" }), 422);
  });

  it("intervals default to today in the clinic's zone; days is limited to 31", async () => {
    const res = await request(url(`/doctors/${doctorId}/availability/intervals`), { headers: PATIENT });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.from, Temporal.Now.zonedDateTimeISO("America/New_York").toPlainDate().toString());
    assert.equal(res.body.data.days, 7);
    assert.deepEqual(res.body.data.workingIntervals, []);
    assert.equal((await request(url(`/doctors/${doctorId}/availability/intervals?days=32`), { headers: PATIENT })).status, 422);
    assert.equal((await request(url(`/doctors/${doctorId}/availability/intervals?from=2030-02-30`), { headers: PATIENT })).status, 422);
  });
});
