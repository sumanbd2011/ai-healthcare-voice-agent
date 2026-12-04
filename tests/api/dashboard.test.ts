import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";

import { newDoctor } from "../contracts/doctor-repository.contract.js";
import { request, startTestServer, type TestServer } from "../helpers/http.js";

process.env["LOG_LEVEL"] = "error";
const { createApp } = await import("../../src/app.js");
const { loadConfig } = await import("../../src/config/index.js");
const { createDependencies } = await import("../../src/dependencies.js");
type AppDependencies = import("../../src/dependencies.js").AppDependencies;

// America/New_York: Monday 2030-03-11 is the day after the spring DST change, so the offset is -04:00.
const ZONE = "America/New_York";
const config = loadConfig({ NODE_ENV: "development", LOG_LEVEL: "error", RATE_LIMIT_MAX_REQUESTS: "100000", CLINIC_TIMEZONE: ZONE });

const as = (id: string, roles: string) => ({ "X-Dev-User-Id": id, "X-Dev-User-Roles": roles });
const STAFF = as("reception-1", "staff");
const ADMIN = as("admin-1", "admin");
const PATIENT_USER = "pt-nadia";
const MONDAY = "2030-03-11";
/** 09:00 local = 13:00Z on this Monday. */
const at = (hhmm: string) => `${MONDAY}T${hhmm}:00.000Z`;

let keys = 0;
const newKey = () => `dash-key-${(keys += 1)}`;

describe("GET /me and GET /dashboard/summary (in memory, America/New_York)", () => {
  let server: TestServer;
  let deps: AppDependencies;
  let origin: string;
  let patientId: string;
  /** Works Monday 09:00-12:00 (30-minute slots). */
  let ana: string;
  /** Works Monday 13:00-15:00 but is on time-off for all of it. */
  let ben: string;
  /** Works only on Tuesdays. */
  let cyd: string;

  const url = (path: string) => `${origin}/api/v1${path}`;
  const summary = (headers: Record<string, string>, query = `?date=${MONDAY}`) => request(url(`/dashboard/summary${query}`), { headers });
  const book = async (doctorId: string, startsAt: string) => {
    const res = await request(url("/appointments"), {
      method: "POST",
      headers: { ...STAFF, "Idempotency-Key": newKey() },
      body: { doctorId, patientId, startsAt },
    });
    assert.equal(res.status, 201, res.text);
    return res.body.data.id as string;
  };
  const schedule = async (doctorId: string, weeklyHours: { day: string; start: string; end: string }[]) => {
    const res = await request(url(`/doctors/${doctorId}/availability`), { method: "PUT", headers: STAFF, body: { slotMinutes: 30, weeklyHours } });
    assert.equal(res.status, 200, res.text);
  };

  beforeEach(async () => {
    await server?.close();
    deps = createDependencies(config);
    server = await startTestServer(createApp(config, deps));
    origin = server.origin;
    ana = (await deps.doctorRepository.create(newDoctor({ firstName: "Ana", lastName: "Zamora" }))).id;
    ben = (await deps.doctorRepository.create(newDoctor({ firstName: "Ben", lastName: "Adams" }))).id;
    cyd = (await deps.doctorRepository.create(newDoctor({ firstName: "Cyd", lastName: "Brook" }))).id;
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
    await schedule(ana, [{ day: "monday", start: "09:00", end: "12:00" }]);
    await schedule(ben, [{ day: "monday", start: "13:00", end: "15:00" }]);
    await schedule(cyd, [{ day: "tuesday", start: "09:00", end: "12:00" }]);
  });
  after(() => server.close());

  it("GET /me: roles, clinic time zone and the linked patient / doctor record", async () => {
    const staff = await request(url("/me"), { headers: STAFF });
    assert.equal(staff.status, 200, staff.text);
    assert.equal(staff.headers.get("cache-control"), "no-store");
    assert.deepEqual(staff.body.data, { id: "reception-1", roles: ["staff"], timeZone: ZONE, patientId: null, doctorId: null });

    const patient = await request(url("/me"), { headers: as(PATIENT_USER, "patient") });
    assert.equal(patient.body.data.patientId, patientId);
    assert.equal(patient.body.data.doctorId, null);

    const doctor = await request(url("/me"), { headers: as(ana.toUpperCase(), "doctor") });
    assert.equal(doctor.body.data.doctorId, ana, "the doctor's own record, in canonical lowercase");

    const unlinked = await request(url("/me"), { headers: as("pt-without-record", "patient") });
    assert.equal(unlinked.body.data.patientId, null);

    assert.equal((await request(url("/me"))).status, 401);
    assert.equal((await request(url("/me"), { method: "POST", headers: STAFF, body: {} })).status, 405);
  });

  it("clinic scope: counts, upcoming bookings and who works that local day", async () => {
    await book(ana, at("13:00"));
    const cancelledId = await book(ana, at("13:30"));
    await book(ana, at("14:00"));
    const tuesday = await request(url(`/doctors/${cyd}/slots?from=2030-03-12&to=2030-03-12`), { headers: STAFF });
    await book(cyd, tuesday.body.data.slots[0].startsAt); // another day: never counted
    const cancel = await request(url(`/appointments/${cancelledId}/cancel`), { method: "POST", headers: STAFF });
    assert.equal(cancel.status, 200, cancel.text);
    const off = await request(url(`/doctors/${ben}/time-off`), {
      method: "POST",
      headers: STAFF,
      body: { startsAt: "2030-03-11T12:00:00-04:00", endsAt: "2030-03-11T16:00:00-04:00" },
    });
    assert.equal(off.status, 201, off.text);

    const res = await summary(STAFF);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const data = res.body.data;
    assert.equal(data.scope, "clinic");
    assert.equal(data.timeZone, ZONE);
    assert.equal(data.date, MONDAY);
    assert.equal(data.startsAt, "2030-03-11T04:00:00.000Z", "local midnight (-04:00) in UTC");
    assert.equal(data.endsAt, "2030-03-12T04:00:00.000Z");
    assert.deepEqual(data.appointments, { total: 3, booked: 2, cancelled: 1 });
    assert.deepEqual(
      data.nextAppointments.map((item: { startsAt: string; status: string }) => [item.startsAt, item.status]),
      [
        [at("13:00"), "booked"],
        [at("14:00"), "booked"],
      ],
    );
    assert.equal(data.nextAppointments[0].localStartsAt, "2030-03-11T09:00:00-04:00");
    assert.equal("reason" in data.nextAppointments[0], true, "same AppointmentResponse shape as /appointments");

    // Ben is on time-off for all his hours, Cyd works only on Tuesdays.
    assert.deepEqual(
      data.doctorsWorkingToday.map((doctor: { doctorId: string }) => doctor.doctorId),
      [ana],
    );
    assert.deepEqual(data.doctorsWorkingToday[0], {
      doctorId: ana,
      firstName: "Ana",
      lastName: "Zamora",
      specialization: "cardiology",
      slotMinutes: 30,
      workingIntervals: [
        {
          date: MONDAY,
          startsAt: at("13:00"),
          endsAt: at("16:00"),
          localStartsAt: "2030-03-11T09:00:00-04:00",
          localEndsAt: "2030-03-11T12:00:00-04:00",
        },
      ],
      bookedCount: 2,
    });

    assert.equal((await summary(ADMIN)).body.data.scope, "clinic");
  });

  it("doctors on the same day are sorted by last name; partial time-off only trims the hours", async () => {
    const off = await request(url(`/doctors/${ben}/time-off`), {
      method: "POST",
      headers: STAFF,
      body: { startsAt: "2030-03-11T14:00:00-04:00", endsAt: "2030-03-11T16:00:00-04:00" },
    });
    assert.equal(off.status, 201, off.text);
    const data = (await summary(STAFF)).body.data;
    assert.deepEqual(
      data.doctorsWorkingToday.map((doctor: { lastName: string }) => doctor.lastName),
      ["Adams", "Zamora"],
    );
    assert.deepEqual(
      data.doctorsWorkingToday[0].workingIntervals.map((interval: { localStartsAt: string; localEndsAt: string }) => [interval.localStartsAt, interval.localEndsAt]),
      [["2030-03-11T13:00:00-04:00", "2030-03-11T14:00:00-04:00"]],
    );
  });

  it("doctor scope: only the signed-in doctor's appointments and hours; patients are refused", async () => {
    await book(ana, at("13:00"));

    const own = await summary(as(ana, "doctor"));
    assert.equal(own.status, 200, own.text);
    assert.equal(own.body.data.scope, "doctor");
    assert.deepEqual(own.body.data.appointments, { total: 1, booked: 1, cancelled: 0 });
    assert.deepEqual(
      own.body.data.doctorsWorkingToday.map((doctor: { doctorId: string }) => doctor.doctorId),
      [ana],
    );

    const other = await summary(as(cyd, "doctor"));
    assert.deepEqual(other.body.data.appointments, { total: 0, booked: 0, cancelled: 0 });
    assert.deepEqual(other.body.data.nextAppointments, []);
    assert.deepEqual(other.body.data.doctorsWorkingToday, [], "Cyd works on Tuesdays only");

    const unknown = await summary(as("not-a-doctor-record", "doctor"));
    assert.equal(unknown.status, 200);
    assert.deepEqual(unknown.body.data.appointments, { total: 0, booked: 0, cancelled: 0 });

    assert.equal((await summary(as(PATIENT_USER, "patient"))).status, 403);
    assert.equal((await summary({})).status, 401);
  });

  it("the day is the clinic's LOCAL date: 23 and 25 hours on DST days; default = today in the clinic", async () => {
    const hours = async (date: string) => {
      const data = (await summary(STAFF, `?date=${date}`)).body.data;
      return (Date.parse(data.endsAt) - Date.parse(data.startsAt)) / 3_600_000;
    };
    assert.equal(await hours("2030-03-10"), 23, "spring forward");
    assert.equal(await hours("2030-11-03"), 25, "fall back");
    assert.equal(await hours("2030-03-11"), 24);

    const todayInClinic = () => Temporal.Now.plainDateISO(ZONE).toString();
    const before = todayInClinic();
    const res = await summary(STAFF, "");
    assert.equal(res.status, 200, res.text);
    assert.ok([before, todayInClinic()].includes(res.body.data.date), "today in the clinic's zone, not the UTC date");

    for (const bad of ["2030-02-30", "11-03-2030", "2030-03-11T00:00:00Z", "today"]) {
      const invalid = await summary(STAFF, `?date=${encodeURIComponent(bad)}`);
      assert.equal(invalid.status, 422, bad);
      assert.equal(invalid.body.error.code, "VALIDATION_ERROR");
    }
  });
});
