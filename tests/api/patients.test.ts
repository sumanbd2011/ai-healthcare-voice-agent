import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { captureOutput } from "../helpers/capture-output.js";
import { request, startTestServer, type TestServer } from "../helpers/http.js";

// The most verbose level: if PHI reached ANY log line, the log-capture test would see it.
process.env["LOG_LEVEL"] = "debug";
const { createApp } = await import("../../src/app.js");
const { loadConfig } = await import("../../src/config/index.js");
const { createDependencies } = await import("../../src/dependencies.js");
const { InMemoryPhiAccessLogRepository } = await import("../../src/modules/patients/patient.repository.js");
type AppDependencies = import("../../src/dependencies.js").AppDependencies;

const config = loadConfig({ NODE_ENV: "development", LOG_LEVEL: "debug", RATE_LIMIT_MAX_REQUESTS: "100000" });

const as = (id: string, roles: string) => ({ "X-Dev-User-Id": id, "X-Dev-User-Roles": roles });
const STAFF = as("reception-1", "staff");
const ADMIN = as("admin-1", "admin");
const DOCTOR = as("doctor-1", "doctor");
const MISSING_ID = "6f1d3c8e-2b7a-4c1e-9f00-000000000000";

/** Fictional patient. Every value is distinctive so the log test can search for it. */
const RAHIM = {
  firstName: "Rahimzz",
  lastName: "Uddinqq",
  dateOfBirth: "1985-04-12",
  phone: "+8801711000111",
  email: "rahim.private@example.com",
  preferredLanguage: "bn",
  userId: "pt-rahim",
};

describe("Patients API (in memory)", () => {
  let server: TestServer;
  let deps: AppDependencies;
  let api: string;

  const start = async (overrides: Partial<AppDependencies> = {}) => {
    await server?.close();
    deps = createDependencies(config, overrides);
    server = await startTestServer(createApp(config, deps));
    api = `${server.origin}/api/v1/patients`;
  };
  const createPatient = async (body: Record<string, unknown> = RAHIM, headers = STAFF) => {
    const res = await request(api, { method: "POST", headers, body });
    assert.equal(res.status, 201, res.text);
    return res;
  };

  beforeEach(() => start());
  after(() => server.close());

  it("staff create a patient: 201, Location, ETag, a generated MRN, and PHI masked in the response", async () => {
    const res = await createPatient();
    const patient = res.body.data;
    assert.match(patient.mrn, /^MRN-\d{6}$/);
    assert.equal(res.headers.get("location"), `/api/v1/patients/${patient.id}`);
    assert.match(res.headers.get("etag") ?? "", /^"[0-9A-F]{16}"$/);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.deepEqual(
      { dateOfBirth: patient.dateOfBirth, phone: patient.phone, email: patient.email, maskedFields: patient.maskedFields },
      { dateOfBirth: "1985-**-**", phone: "+*********0111", email: "r***@example.com", maskedFields: ["dateOfBirth", "phone", "email"] },
    );
    assert.ok(!res.text.includes(RAHIM.phone) && !res.text.includes(RAHIM.email) && !res.text.includes(RAHIM.dateOfBirth));
  });

  it("validates input: E.164 phone, real past date of birth, no unknown fields (an MRN can't be supplied)", async () => {
    const bad = async (body: Record<string, unknown>) => (await request(api, { method: "POST", headers: STAFF, body })).status;
    assert.equal(await bad({ ...RAHIM, phone: "01711000111" }), 422);
    assert.equal(await bad({ ...RAHIM, dateOfBirth: "2999-01-01" }), 422);
    assert.equal(await bad({ ...RAHIM, dateOfBirth: "1985-02-30" }), 422);
    assert.equal(await bad({ ...RAHIM, mrn: "MRN-999999" }), 422);
    assert.equal(await bad({ ...RAHIM, phone: "+*********0111" }), 422, "a masked value can't be saved back");
  });

  it("list and search are masked; search by name, MRN or phone", async () => {
    const created = (await createPatient()).body.data;
    await createPatient({ ...RAHIM, firstName: "Nusrat", lastName: "Jahan", phone: "+8801911000222", userId: null });

    const all = await request(`${api}?sortBy=lastName`, { headers: STAFF });
    assert.equal(all.status, 200);
    assert.equal(all.body.pagination.totalRecords, 2);
    assert.ok(all.body.data.every((p: { phone: string }) => p.phone.includes("*")));
    assert.ok(!all.text.includes(RAHIM.phone));

    const search = async (term: string) =>
      (await request(`${api}?search=${encodeURIComponent(term)}`, { headers: STAFF })).body.data.map((p: { id: string }) => p.id);
    assert.deepEqual(await search("uddin"), [created.id]);
    assert.deepEqual(await search(created.mrn), [created.id]);
    assert.deepEqual(await search(RAHIM.phone), [created.id]);
  });

  it("caller lookup by phone returns the whole family, masked; staff and admin only", async () => {
    await createPatient({ ...RAHIM, userId: null });
    await createPatient({ ...RAHIM, firstName: "Amina", userId: null });
    const found = await request(`${api}/lookup?phone=${encodeURIComponent(RAHIM.phone)}`, { headers: STAFF });
    assert.equal(found.status, 200);
    assert.deepEqual(found.body.data.map((p: { firstName: string }) => p.firstName), ["Amina", "Rahimzz"]);
    assert.ok(!found.text.includes(RAHIM.phone));
    assert.deepEqual((await request(`${api}/lookup?phone=%2B15550000000`, { headers: ADMIN })).body.data, []);
    assert.equal((await request(`${api}/lookup?phone=12345`, { headers: STAFF })).status, 422);
    assert.equal((await request(`${api}/lookup?phone=${encodeURIComponent(RAHIM.phone)}`, { headers: as("pt-rahim", "patient") })).status, 403);
  });

  it("RBAC: doctors have no patient access yet; patients see only their own record; staff get 404 for a missing one", async () => {
    const mine = (await createPatient()).body.data;
    const other = (await createPatient({ ...RAHIM, userId: "pt-someone-else" })).body.data;
    const self = as("pt-rahim", "patient");

    assert.equal((await request(api, { headers: DOCTOR })).status, 403);
    assert.equal((await request(`${api}/${mine.id}`, { headers: DOCTOR })).status, 403);
    assert.equal((await request(api, { headers: self })).status, 403, "patients can't list");

    assert.equal((await request(`${api}/${mine.id}`, { headers: self })).status, 200);
    const me = await request(`${api}/me`, { headers: self });
    assert.equal(me.body.data.id, mine.id);
    assert.equal((await request(`${api}/${other.id}`, { headers: self })).status, 403);
    assert.equal((await request(`${api}/${MISSING_ID}`, { headers: self })).status, 403, "same answer as 'not yours'");
    assert.equal((await request(`${api}/me`, { headers: as("pt-unlinked", "patient") })).status, 404);
    assert.equal((await request(`${api}/me`, { headers: STAFF })).status, 403);

    assert.equal((await request(`${api}/${MISSING_ID}`, { headers: STAFF })).status, 404);
    assert.equal((await request(`${api}/${mine.id}`, { method: "PATCH", headers: self, body: { firstName: "X" } })).status, 403);
    assert.equal((await request(`${api}/${mine.id}`, { method: "DELETE", headers: STAFF })).status, 403, "delete is admin-only");
    assert.equal((await request(`${api}/${mine.id}`, { method: "DELETE", headers: ADMIN })).status, 204);
  });

  it("reveal returns one real value (no-store) and records who/what/when, never the value", async () => {
    const patient = (await createPatient()).body.data;
    const revealed = await request(`${api}/${patient.id}/reveal`, { method: "POST", headers: STAFF, body: { field: "phone" } });
    assert.equal(revealed.status, 200);
    assert.deepEqual(revealed.body.data, { field: "phone", value: RAHIM.phone });
    assert.equal(revealed.headers.get("cache-control"), "no-store");

    const own = await request(`${api}/${patient.id}/reveal`, { method: "POST", headers: as("pt-rahim", "patient"), body: { field: "dateOfBirth" } });
    assert.deepEqual(own.body.data, { field: "dateOfBirth", value: RAHIM.dateOfBirth });

    const log = await request(`${api}/${patient.id}/access-log`, { headers: ADMIN });
    assert.equal(log.status, 200);
    assert.deepEqual(
      log.body.data.map(({ field, actorId, actorRoles, action }: Record<string, unknown>) => ({ field, actorId, actorRoles, action })),
      [
        { field: "dateOfBirth", actorId: "pt-rahim", actorRoles: ["patient"], action: "reveal" },
        { field: "phone", actorId: "reception-1", actorRoles: ["staff"], action: "reveal" },
      ],
    );
    assert.ok(log.body.data.every((entry: { requestId: string | null }) => typeof entry.requestId === "string"));
    assert.ok(!log.text.includes(RAHIM.phone) && !log.text.includes(RAHIM.dateOfBirth), "the audit never stores values");
    assert.equal((await request(`${api}/${patient.id}/access-log`, { headers: STAFF })).status, 403, "admin only");
  });

  it("reveal: unknown field → 422; another patient's record → 403 and nothing is logged as revealed", async () => {
    const patient = (await createPatient({ ...RAHIM, userId: "pt-other" })).body.data;
    assert.equal((await request(`${api}/${patient.id}/reveal`, { method: "POST", headers: STAFF, body: { field: "firstName" } })).status, 422);
    assert.equal((await request(`${api}/${patient.id}/reveal`, { method: "POST", headers: as("pt-rahim", "patient"), body: { field: "phone" } })).status, 403);
    assert.equal((await request(`${api}/${patient.id}/reveal`, { method: "POST", headers: DOCTOR, body: { field: "phone" } })).status, 403);
    assert.equal((await request(`${api}/${patient.id}/access-log`, { headers: ADMIN })).body.pagination.totalRecords, 0);
  });

  it("fails closed: if the audit entry can't be written, the value is NOT returned", async () => {
    const failingLog = new InMemoryPhiAccessLogRepository();
    failingLog.record = async () => {
      throw new Error("audit store unavailable");
    };
    await start({ phiAccessLog: failingLog });
    const patient = (await createPatient()).body.data;
    const res = await request(`${api}/${patient.id}/reveal`, { method: "POST", headers: STAFF, body: { field: "phone" } });
    assert.equal(res.status, 500);
    assert.ok(!res.text.includes(RAHIM.phone));
  });

  it("PATCH with If-Match: stale → 412; a login linked twice → 409 { field: userId }", async () => {
    const created = await createPatient();
    const etag = created.headers.get("etag") ?? "";
    const ok = await request(`${api}/${created.body.data.id}`, { method: "PATCH", headers: { ...STAFF, "If-Match": etag }, body: { phone: "+8801811000333" } });
    assert.equal(ok.status, 200);
    assert.notEqual(ok.headers.get("etag"), etag);
    const stale = await request(`${api}/${created.body.data.id}`, { method: "PATCH", headers: { ...STAFF, "If-Match": etag }, body: { firstName: "Late" } });
    assert.equal(stale.status, 412);

    const second = (await createPatient({ ...RAHIM, userId: null })).body.data;
    const duplicate = await request(`${api}/${second.id}`, { method: "PATCH", headers: STAFF, body: { userId: RAHIM.userId } });
    assert.equal(duplicate.status, 409);
    assert.deepEqual(duplicate.body.error.details, { field: "userId" });
  });

  it("never logs PHI: create, list, search, lookup, read, update, reveal and errors leave only IDs in the logs", async () => {
    const output = await captureOutput(async () => {
      const patient = (await createPatient()).body.data;
      await request(`${api}?search=${encodeURIComponent(RAHIM.lastName)}`, { headers: STAFF });
      await request(`${api}?search=${encodeURIComponent(RAHIM.phone)}`, { headers: STAFF });
      await request(`${api}/lookup?phone=${encodeURIComponent(RAHIM.phone)}`, { headers: STAFF });
      await request(`${api}/${patient.id}`, { headers: as("pt-rahim", "patient") });
      await request(`${api}/${patient.id}`, { method: "PATCH", headers: STAFF, body: { email: "rahim.new.private@example.com" } });
      for (const field of ["phone", "dateOfBirth", "email"]) {
        await request(`${api}/${patient.id}/reveal`, { method: "POST", headers: STAFF, body: { field } });
      }
      await request(api, { method: "POST", headers: STAFF, body: { ...RAHIM, phone: "+880-bad-phone-777" } });
      await request(api, { method: "POST", headers: STAFF, body: { ...RAHIM, userId: RAHIM.userId } });
    });
    assert.match(output, /Patient created/);
    assert.match(output, /Patient field revealed/);
    for (const value of [RAHIM.firstName, RAHIM.lastName, RAHIM.phone, "1711000111", RAHIM.email, "rahim.new.private", RAHIM.dateOfBirth, "bad-phone-777", "MRN-0"]) {
      assert.ok(!output.includes(value), `PHI "${value}" leaked into the logs`);
    }
  });
});
