import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";

import { newDoctor } from "../contracts/doctor-repository.contract.js";
import { request, startTestServer, type TestServer } from "../helpers/http.js";

process.env["LOG_LEVEL"] = "error";
const { createApp } = await import("../../src/app.js");
const { loadConfig } = await import("../../src/config/index.js");
const { createDependencies } = await import("../../src/dependencies.js");
type AppDependencies = import("../../src/dependencies.js").AppDependencies;

// Asia/Dhaka = UTC+6 all year: 09:00 local = 03:00Z. (DST behaviour is covered in availability tests.)
const config = loadConfig({ NODE_ENV: "development", LOG_LEVEL: "error", RATE_LIMIT_MAX_REQUESTS: "100000", CLINIC_TIMEZONE: "Asia/Dhaka" });

const as = (id: string, roles: string) => ({ "X-Dev-User-Id": id, "X-Dev-User-Roles": roles });
const STAFF = as("reception-1", "staff");
const ADMIN = as("admin-1", "admin");
const PATIENT_USER = "pt-nadia";
const PATIENT = as(PATIENT_USER, "patient");
const MISSING_ID = "6f1d3c8e-2b7a-4c1e-9f00-000000000000";
/** Monday 2030-01-07, 09:00-12:00 Dhaka, 30-minute slots: 03:00Z ... 05:30Z. */
const MONDAY = "2030-01-07";
const slotAt = (hhmm: string) => `${MONDAY}T${hhmm}:00.000Z`;

let keys = 0;
const newKey = () => `test-key-${(keys += 1)}`;

describe("Appointments API (in memory, Asia/Dhaka)", () => {
  let server: TestServer;
  let deps: AppDependencies;
  let origin: string;
  let doctorId: string;
  let patientId: string;
  let otherPatientId: string;
  let DOCTOR: Record<string, string>;

  const url = (path: string) => `${origin}/api/v1${path}`;
  const book = (body: Record<string, unknown>, headers: Record<string, string> = STAFF, key: string | null = newKey()) =>
    request(url("/appointments"), { method: "POST", headers: key === null ? headers : { ...headers, "Idempotency-Key": key }, body });
  const bookSlot = (startsAt: string, overrides: Record<string, unknown> = {}, headers: Record<string, string> = STAFF) =>
    book({ doctorId, patientId, startsAt, ...overrides }, headers);
  const slotsOf = async (query = `from=${MONDAY}&to=${MONDAY}`) => {
    const res = await request(url(`/doctors/${doctorId}/slots?${query}`), { headers: PATIENT });
    assert.equal(res.status, 200, res.text);
    return res.body.data.slots.map((slot: { startsAt: string }) => slot.startsAt);
  };

  beforeEach(async () => {
    await server?.close();
    deps = createDependencies(config);
    server = await startTestServer(createApp(config, deps));
    origin = server.origin;
    doctorId = (await deps.doctorRepository.create(newDoctor())).id;
    DOCTOR = as(doctorId, "doctor");
    const at = "2026-12-01T00:00:00.000Z";
    const patient = { lastName: "Karim", dateOfBirth: "1990-01-31", phone: "+8801711222333", email: null, preferredLanguage: "bn" as const, createdAt: at, updatedAt: at };
    patientId = (await deps.patientRepository.create({ ...patient, firstName: "Nadia", userId: PATIENT_USER })).id;
    otherPatientId = (await deps.patientRepository.create({ ...patient, firstName: "Other", userId: null })).id;
    const schedule = await request(url(`/doctors/${doctorId}/availability`), {
      method: "PUT",
      headers: STAFF,
      body: { slotMinutes: 30, weeklyHours: [{ day: "monday", start: "09:00", end: "12:00" }] },
    });
    assert.equal(schedule.status, 200, schedule.text);
  });
  after(() => server.close());

  it("GET /doctors/:id/slots: the fixed grid minus time-off and booked slots; range checks", async () => {
    assert.deepEqual(await slotsOf(), ["03:00", "03:30", "04:00", "04:30", "05:00", "05:30"].map(slotAt));
    const res = await request(url(`/doctors/${doctorId}/slots?from=${MONDAY}&to=${MONDAY}`), { headers: PATIENT });
    assert.equal(res.body.data.slots[0].localStartsAt, "2030-01-07T09:00:00+06:00");
    assert.equal(res.body.data.slotMinutes, 30);

    const off = await request(url(`/doctors/${doctorId}/time-off`), {
      method: "POST",
      headers: STAFF,
      body: { startsAt: "2030-01-07T10:15:00+06:00", endsAt: "2030-01-07T11:00:00+06:00" },
    });
    assert.equal(off.status, 201, off.text);
    assert.equal((await bookSlot(slotAt("03:00"))).status, 201);
    // 10:00-10:30 and 10:30-11:00 overlap the time-off; 09:00 is booked.
    assert.deepEqual(await slotsOf(), ["03:30", "05:00", "05:30"].map(slotAt));
    assert.deepEqual(await slotsOf(`from=${MONDAY}&to=2030-01-13`), ["03:30", "05:00", "05:30"].map(slotAt), "one Monday in the week");

    const status = async (query: string) => (await request(url(`/doctors/${doctorId}/slots?${query}`), { headers: PATIENT })).status;
    assert.equal(await status("from=2030-01-07&to=2030-01-06"), 422);
    assert.equal(await status("from=2030-01-01&to=2030-02-01"), 422, "32 days");
    assert.equal(await status("from=2030-01-01&to=2030-01-31"), 200, "31 days");
    assert.equal((await request(url(`/doctors/${MISSING_ID}/slots`), { headers: PATIENT })).status, 404);
  });

  it("books: 201 + Location + ETag + no-store; a retry with the same key replays; a reused key with another body → 422", async () => {
    const key = "booking-attempt-1";
    const body = { doctorId, patientId, startsAt: "2030-01-07T09:30:00+06:00", reason: "Fever" };
    const first = await book(body, STAFF, key);
    assert.equal(first.status, 201, first.text);
    const appointment = first.body.data;
    assert.equal(appointment.startsAt, slotAt("03:30"));
    assert.equal(appointment.endsAt, slotAt("04:00"));
    assert.equal(appointment.localStartsAt, "2030-01-07T09:30:00+06:00");
    assert.equal(appointment.status, "booked");
    assert.equal(appointment.createdBy, "reception-1");
    assert.equal(first.headers.get("location"), `/api/v1/appointments/${appointment.id}`);
    assert.match(first.headers.get("etag") ?? "", /^"[0-9A-F]{16}"$/);
    assert.equal(first.headers.get("cache-control"), "no-store");
    assert.equal(first.headers.get("idempotent-replayed"), null);

    // Same key + same body (even written with "Z" instead of +06:00) = a retry: same appointment.
    const retry = await book({ ...body, startsAt: slotAt("03:30") }, STAFF, key);
    assert.equal(retry.status, 201, retry.text);
    assert.equal(retry.body.data.id, appointment.id);
    assert.equal(retry.headers.get("idempotent-replayed"), "true");

    const reused = await book({ ...body, reason: "Something else" }, STAFF, key);
    assert.equal(reused.status, 422);
    assert.equal(reused.body.error.code, "IDEMPOTENCY_KEY_REUSED");
    // Keys are per user: another receptionist may use the same key for their own booking.
    assert.equal((await book({ ...body, startsAt: slotAt("04:00") }, as("reception-2", "staff"), key)).status, 201);

    assert.equal((await book(body, STAFF, null)).status, 400, "Idempotency-Key is required");
    assert.equal((await book(body, STAFF, "has spaces")).status, 400);
    assert.equal((await book(body, STAFF, "x".repeat(101))).status, 400);
  });

  it("rejects starts that are not free future grid slots: 422 off-grid/outside hours/past; 409 SLOT_UNAVAILABLE in time-off or taken", async () => {
    const issue = async (startsAt: string) => {
      const res = await bookSlot(startsAt);
      return `${res.status} ${res.body.error?.code}`;
    };
    assert.equal(await issue(slotAt("03:10")), "422 VALIDATION_ERROR", "off the grid");
    assert.equal(await issue(slotAt("06:00")), "422 VALIDATION_ERROR", "12:00 local: after hours");
    assert.equal(await issue("2030-01-08T03:00:00.000Z"), "422 VALIDATION_ERROR", "Tuesday: not a working day");
    assert.equal(await issue("2020-01-06T03:00:00.000Z"), "422 VALIDATION_ERROR", "in the past");
    assert.equal(await issue("2030-01-07T09:00:00"), "422 VALIDATION_ERROR", "no offset");

    await request(url(`/doctors/${doctorId}/time-off`), {
      method: "POST",
      headers: STAFF,
      body: { startsAt: slotAt("04:00"), endsAt: slotAt("05:00") },
    });
    assert.equal(await issue(slotAt("04:30")), "409 SLOT_UNAVAILABLE", "time-off");
    assert.equal(await issue(slotAt("03:00")), "201 undefined");
    assert.equal(await issue(slotAt("03:00")), "409 SLOT_UNAVAILABLE", "already booked");
    assert.equal((await bookSlot(slotAt("05:00"), { doctorId: MISSING_ID })).status, 404);
    assert.equal((await bookSlot(slotAt("05:00"), { patientId: MISSING_ID })).status, 404);
  });

  it("20 parallel bookings of one slot → exactly 1 × 201 and 19 × 409 SLOT_UNAVAILABLE", async () => {
    const responses = await Promise.all(Array.from({ length: 20 }, () => bookSlot(slotAt("04:00"))));
    const statuses = responses.map((res) => res.status);
    assert.equal(statuses.filter((status) => status === 201).length, 1, statuses.join(","));
    const conflicts = responses.filter((res) => res.status === 409);
    assert.equal(conflicts.length, 19);
    for (const conflict of conflicts) assert.equal(conflict.body.error.code, "SLOT_UNAVAILABLE");
    const list = await request(url(`/appointments?doctorId=${doctorId}`), { headers: STAFF });
    assert.equal(list.body.pagination.totalRecords, 1);
  });

  it("access: patients book/see only their own; doctors see/cancel only theirs and cannot book", async () => {
    const mine = await bookSlot(slotAt("03:00"), {}, PATIENT);
    assert.equal(mine.status, 201, mine.text);
    assert.equal((await bookSlot(slotAt("03:30"), { patientId: otherPatientId }, PATIENT)).status, 403);
    assert.equal((await bookSlot(slotAt("03:30"), {}, DOCTOR)).status, 403);
    const theirs = (await bookSlot(slotAt("04:00"), { patientId: otherPatientId })).body.data;

    const get = (id: string, headers: Record<string, string>) => request(url(`/appointments/${id}`), { headers });
    assert.equal((await get(mine.body.data.id, PATIENT)).status, 200);
    assert.equal((await get(theirs.id, PATIENT)).status, 403);
    assert.equal((await get(MISSING_ID, PATIENT)).status, 403, "same answer as 'not yours'");
    assert.equal((await get(MISSING_ID, STAFF)).status, 404);
    assert.equal((await get(theirs.id, DOCTOR)).status, 200);
    assert.equal((await get(theirs.id, as(MISSING_ID, "doctor"))).status, 403);

    const listFor = async (headers: Record<string, string>, query = "") => {
      const res = await request(url(`/appointments${query}`), { headers });
      return res.status === 200 ? res.body.data.map((item: { id: string }) => item.id).sort() : res.status;
    };
    assert.deepEqual(await listFor(PATIENT), [mine.body.data.id]);
    assert.equal(await listFor(PATIENT, `?patientId=${otherPatientId}`), 403);
    assert.deepEqual(await listFor(DOCTOR), [mine.body.data.id, theirs.id].sort());
    assert.deepEqual(await listFor(as(MISSING_ID, "doctor")), []);
    assert.equal(await listFor(DOCTOR, `?doctorId=${MISSING_ID}`), 403);
    assert.deepEqual(await listFor(STAFF, `?patientId=${otherPatientId}&status=booked`), [theirs.id]);
    assert.deepEqual(await listFor(STAFF, `?from=${encodeURIComponent(slotAt("03:30"))}`), [theirs.id]);
    assert.equal((await request(url("/appointments"), { headers: as("pt-unlinked", "patient") })).status, 403);

    const cancel = await request(url(`/appointments/${theirs.id}/cancel`), { method: "POST", headers: DOCTOR });
    assert.equal(cancel.status, 200, cancel.text);
    assert.equal((await request(url(`/appointments/${mine.body.data.id}/cancel`), { method: "POST", headers: as(MISSING_ID, "doctor") })).status, 403);
  });

  it("reschedule: If-Match required (428), stale → 412, moves to a free slot and frees the old one; taken → 409", async () => {
    const created = await bookSlot(slotAt("03:00"));
    const id = created.body.data.id;
    const etag = created.headers.get("etag") ?? "";
    await bookSlot(slotAt("04:00"));
    const move = (startsAt: string, headers: Record<string, string>) =>
      request(url(`/appointments/${id}`), { method: "PATCH", headers, body: { startsAt } });

    const noPrecondition = await move(slotAt("05:00"), STAFF);
    assert.equal(noPrecondition.status, 428);
    assert.equal(noPrecondition.body.error.code, "PRECONDITION_REQUIRED");
    assert.equal((await move(slotAt("05:00"), { ...STAFF, "If-Match": '"0000000000000001"' })).status, 412);
    const taken = await move(slotAt("04:00"), { ...STAFF, "If-Match": etag });
    assert.equal(taken.status, 409);
    assert.equal(taken.body.error.code, "SLOT_UNAVAILABLE");
    assert.equal((await move(slotAt("05:10"), { ...STAFF, "If-Match": etag })).status, 422);
    assert.equal((await move(slotAt("05:00"), { ...DOCTOR, "If-Match": etag })).status, 403, "doctors don't reschedule");

    const moved = await move(slotAt("05:00"), { ...STAFF, "If-Match": etag });
    assert.equal(moved.status, 200, moved.text);
    assert.equal(moved.body.data.startsAt, slotAt("05:00"));
    assert.notEqual(moved.headers.get("etag"), etag);
    assert.deepEqual(await slotsOf(), ["03:00", "03:30", "04:30", "05:30"].map(slotAt), "03:00 is free again");

    const cancelled = await request(url(`/appointments/${id}/cancel`), { method: "POST", headers: STAFF });
    const afterCancel = await move(slotAt("05:30"), { ...STAFF, "If-Match": cancelled.headers.get("etag") ?? "" });
    assert.equal(afterCancel.status, 409);
  });

  it("cancel: idempotent (200 twice), frees the slot, honours a stale If-Match (412)", async () => {
    const created = await bookSlot(slotAt("03:00"));
    const id = created.body.data.id;
    assert.equal((await request(url(`/appointments/${id}/cancel`), { method: "POST", headers: { ...STAFF, "If-Match": '"0000000000000001"' } })).status, 412);
    const first = await request(url(`/appointments/${id}/cancel`), { method: "POST", headers: PATIENT });
    assert.equal(first.status, 200, first.text);
    assert.equal(first.body.data.status, "cancelled");
    assert.equal(first.body.data.cancelledBy, PATIENT_USER);
    const again = await request(url(`/appointments/${id}/cancel`), { method: "POST", headers: STAFF });
    assert.equal(again.status, 200);
    assert.deepEqual(again.body.data, first.body.data);
    assert.equal((await bookSlot(slotAt("03:00"))).status, 201, "the slot can be booked again");
    assert.equal((await request(url(`/appointments/${MISSING_ID}/cancel`), { method: "POST", headers: STAFF })).status, 404);
  });

  it("parallel reschedules of two appointments into one free slot → one 200, one 409", async () => {
    const a = await bookSlot(slotAt("03:00"));
    const b = await bookSlot(slotAt("03:30"));
    const [ra, rb] = await Promise.all(
      [a, b].map((res) =>
        request(url(`/appointments/${res.body.data.id}`), {
          method: "PATCH",
          headers: { ...STAFF, "If-Match": res.headers.get("etag") ?? "" },
          body: { startsAt: slotAt("05:30") },
        }),
      ),
    );
    assert.deepEqual([ra!.status, rb!.status].sort(), [200, 409]);
  });

  it("CORS: browsers may send Idempotency-Key and read Idempotent-Replayed", async () => {
    const preflight = await fetch(url("/appointments"), {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:5173", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "idempotency-key" },
    });
    assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /Idempotency-Key/);
    const res = await fetch(url(`/doctors/${doctorId}/slots`), { headers: { ...PATIENT, Origin: "http://localhost:5173" } });
    assert.match(res.headers.get("access-control-expose-headers") ?? "", /Idempotent-Replayed/);
  });

  it("doctors can read and reveal THEIR patients (a booked appointment), and lose access when it is cancelled", async () => {
    const patientUrl = url(`/patients/${patientId}`);
    assert.equal((await request(patientUrl, { headers: DOCTOR })).status, 403);
    const booked = await bookSlot(slotAt("03:00"));
    const read = await request(patientUrl, { headers: DOCTOR });
    assert.equal(read.status, 200, read.text);
    assert.equal(read.body.data.phone.includes("*"), true, "still masked");
    const reveal = await request(`${patientUrl}/reveal`, { method: "POST", headers: DOCTOR, body: { field: "phone" } });
    assert.equal(reveal.status, 200);
    assert.equal((await request(url(`/patients/${otherPatientId}`), { headers: DOCTOR })).status, 403);
    assert.equal((await request(url("/patients"), { headers: DOCTOR })).status, 403, "still no list access");

    await request(url(`/appointments/${booked.body.data.id}/cancel`), { method: "POST", headers: STAFF });
    assert.equal((await request(patientUrl, { headers: DOCTOR })).status, 403);
  });

  it("a retry racing its own first attempt (same Idempotency-Key) is answered as a replay, never 409", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () => book({ doctorId, patientId, startsAt: slotAt("03:00") }, STAFF, "parallel-retry-key")),
    );
    assert.deepEqual(
      results.map((res) => res.status),
      Array.from({ length: 10 }, () => 201),
      results.map((res) => res.text).join(" | "),
    );
    assert.equal(new Set(results.map((res) => res.body.data.id)).size, 1, "one appointment");
    assert.equal(results.filter((res) => res.headers.get("idempotent-replayed") === "true").length, 9);
    assert.deepEqual(await slotsOf(), ["03:30", "04:00", "04:30", "05:00", "05:30"].map(slotAt));
  });

  it("a user who is both doctor and patient still can't reschedule another patient's appointment with them", async () => {
    const created = await bookSlot(slotAt("03:00"));
    const both = as(doctorId, "doctor,patient");
    assert.equal((await request(url(`/appointments/${created.body.data.id}`), { headers: both })).status, 200, "may read: their appointment as doctor");
    const res = await request(url(`/appointments/${created.body.data.id}`), {
      method: "PATCH",
      headers: { ...both, "If-Match": created.headers.get("etag") ?? "" },
      body: { startsAt: slotAt("05:00") },
    });
    assert.equal(res.status, 403, res.text);
  });
});
