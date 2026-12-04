import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { request, startTestServer, type TestServer } from "../helpers/http.js";

process.env["LOG_LEVEL"] = "error";
const { createApp } = await import("../../src/app.js");
const { loadConfig } = await import("../../src/config/index.js");
const { createDependencies } = await import("../../src/dependencies.js");
const { seedDoctors } = await import("../../src/modules/doctors/doctor.seed.js");

const config = loadConfig({ NODE_ENV: "development", LOG_LEVEL: "error", RATE_LIMIT_MAX_REQUESTS: "100000" });

const as = (id: string, roles: string) => ({ "X-Dev-User-Id": id, "X-Dev-User-Roles": roles });
const ADMIN = as("admin-1", "admin");
const PATIENT = as("patient-1", "patient");
const MISSING_ID = "6f1d3c8e-2b7a-4c1e-9f00-000000000000";

const newDoctor = {
  firstName: "Test",
  lastName: "Doctor",
  email: "Test.Doctor@Clinic.Example",
  phone: "+15550199999",
  specialization: "neurology",
  licenseNumber: "md-77777",
  yearsOfExperience: 4,
};

describe("Doctors API", () => {
  let server: TestServer;
  let api: string;

  // A fresh, seeded store for every test keeps tests independent of each other.
  beforeEach(async () => {
    await server?.close();
    const deps = createDependencies(config);
    await seedDoctors(deps.doctorRepository);
    server = await startTestServer(createApp(config, deps));
    api = `${server.origin}/api/v1/doctors`;
  });
  after(() => server.close());

  async function firstDoctorId(): Promise<string> {
    const { body } = await request(`${api}?pageSize=1`, { headers: ADMIN });
    return body.data[0].id;
  }

  describe("authentication and authorization", () => {
    it("401 without credentials, with WWW-Authenticate", async () => {
      const res = await request(api);
      assert.equal(res.status, 401);
      assert.equal(res.body.error.code, "UNAUTHORIZED");
      assert.equal(res.headers.get("www-authenticate"), "Bearer");
    });

    it("401 for malformed mock headers", async () => {
      assert.equal((await request(api, { headers: as("bad id!", "admin") })).status, 401);
      assert.equal((await request(api, { headers: as("user-1", "superuser") })).status, 401);
      assert.equal((await request(api, { headers: { "X-Dev-User-Roles": "admin" } })).status, 401);
    });

    it("any role may read", async () => {
      for (const role of ["patient", "doctor", "admin"]) {
        assert.equal((await request(api, { headers: as("u1", role) })).status, 200, role);
      }
    });

    it("403 when a patient or doctor tries admin-only writes", async () => {
      const id = await firstDoctorId();
      for (const headers of [PATIENT, as("d1", "doctor")]) {
        assert.equal((await request(api, { method: "POST", headers, body: newDoctor })).status, 403);
        assert.equal((await request(`${api}/${id}`, { method: "DELETE", headers })).status, 403);
        assert.equal((await request(`${api}/${id}`, { method: "PUT", headers, body: newDoctor })).status, 403);
      }
      const res = await request(`${api}/${id}`, { method: "PATCH", headers: PATIENT, body: { phone: "+15550100999" } });
      assert.equal(res.status, 403);
      assert.equal(res.body.error.code, "FORBIDDEN");
    });

    it("admin-only fields are hidden from non-admins (DTO, not entity)", async () => {
      const patientView = (await request(api, { headers: PATIENT })).body.data[0];
      const adminView = (await request(api, { headers: ADMIN })).body.data[0];
      assert.equal("licenseNumber" in patientView, false);
      assert.equal("internalNotes" in patientView, false);
      assert.match(adminView.licenseNumber, /^MD-/);
      assert.equal(adminView.internalNotes, null);
      assert.match(patientView.fullName, /^Dr\. /);
    });
  });

  describe("GET /doctors (pagination, search, filter, sort)", () => {
    it("returns the first page with pagination metadata", async () => {
      const res = await request(api, { headers: PATIENT });
      assert.equal(res.status, 200);
      assert.equal(res.body.success, true);
      assert.equal(res.body.data.length, 10);
      assert.deepEqual(res.body.pagination, {
        currentPage: 1,
        pageSize: 20,
        totalRecords: 10,
        totalPages: 1,
        hasNextPage: false,
        hasPreviousPage: false,
      });
    });

    it("paginates", async () => {
      const res = await request(`${api}?page=2&pageSize=3`, { headers: PATIENT });
      assert.equal(res.body.data.length, 3);
      assert.deepEqual(res.body.pagination, {
        currentPage: 2,
        pageSize: 3,
        totalRecords: 10,
        totalPages: 4,
        hasNextPage: true,
        hasPreviousPage: true,
      });
      const last = await request(`${api}?page=4&pageSize=3`, { headers: PATIENT });
      assert.equal(last.body.data.length, 1);
      const beyond = await request(`${api}?page=9&pageSize=3`, { headers: PATIENT });
      assert.equal(beyond.status, 200);
      assert.deepEqual(beyond.body.data, []);
    });

    it("rejects pageSize above the maximum and other invalid query values", async () => {
      for (const query of ["pageSize=101", "pageSize=0", "page=0", "page=abc", "sortBy=password", "sortOrder=up", "specialization=astrology"]) {
        const res = await request(`${api}?${query}`, { headers: PATIENT });
        assert.equal(res.status, 422, query);
        assert.equal(res.body.error.code, "VALIDATION_ERROR");
        assert.equal(res.body.error.details.issues[0].location, "query");
      }
    });

    it("searches first name, last name and email case-insensitively", async () => {
      const byName = await request(`${api}?search=ANA`, { headers: PATIENT });
      assert.deepEqual(
        byName.body.data.map((d: { firstName: string }) => d.firstName).sort(),
        ["Ana", "Dana", "Hana"],
      );
      const byEmail = await request(`${api}?search=isaac.mensah@`, { headers: PATIENT });
      assert.equal(byEmail.body.pagination.totalRecords, 1);
      const none = await request(`${api}?search=zzz`, { headers: PATIENT });
      assert.equal(none.body.pagination.totalRecords, 0);
      assert.equal(none.body.pagination.totalPages, 0);
    });

    it("filters by specialization", async () => {
      const res = await request(`${api}?specialization=cardiology`, { headers: PATIENT });
      assert.equal(res.body.pagination.totalRecords, 2);
      assert.ok(res.body.data.every((d: { specialization: string }) => d.specialization === "cardiology"));
    });

    it("sorts by the requested field and direction", async () => {
      const byLastName = await request(api, { headers: PATIENT });
      const lastNames = byLastName.body.data.map((d: { lastName: string }) => d.lastName);
      assert.deepEqual(lastNames, [...lastNames].sort((a, b) => a.localeCompare(b)));

      const res = await request(`${api}?sortBy=yearsOfExperience&sortOrder=desc&pageSize=3`, { headers: PATIENT });
      assert.deepEqual(
        res.body.data.map((d: { yearsOfExperience: number }) => d.yearsOfExperience),
        [25, 20, 15],
      );
    });
  });

  describe("GET /doctors/:id", () => {
    it("returns one doctor", async () => {
      const id = await firstDoctorId();
      const res = await request(`${api}/${id}`, { headers: PATIENT });
      assert.equal(res.status, 200);
      assert.equal(res.body.data.id, id);
    });

    it("422 for an ID that is not a UUID, 404 for an unknown UUID", async () => {
      const invalid = await request(`${api}/123`, { headers: PATIENT });
      assert.equal(invalid.status, 422);
      assert.deepEqual(invalid.body.error.details.issues[0], {
        location: "params",
        field: "id",
        message: "id must be a valid UUID",
        code: "invalid_format",
      });
      const missing = await request(`${api}/${MISSING_ID}`, { headers: PATIENT });
      assert.equal(missing.status, 404);
      assert.equal(missing.body.error.code, "NOT_FOUND");
    });
  });

  describe("POST /doctors", () => {
    it("201 with Location header; normalizes and defaults fields", async () => {
      const res = await request(api, { method: "POST", headers: ADMIN, body: newDoctor });
      assert.equal(res.status, 201);
      const created = res.body.data;
      assert.equal(res.headers.get("location"), `/api/v1/doctors/${created.id}`);
      assert.equal(created.email, "test.doctor@clinic.example");
      assert.equal(created.licenseNumber, "MD-77777");
      assert.equal(created.isAcceptingNewPatients, true);
      assert.equal(created.internalNotes, null);
      assert.equal((await request(`${server.origin}${res.headers.get("location")}`, { headers: PATIENT })).status, 200);
    });

    it("422 listing every invalid field, including unknown ones", async () => {
      const res = await request(api, {
        method: "POST",
        headers: ADMIN,
        body: { ...newDoctor, email: "not-an-email", phone: "555", yearsOfExperience: -1, role: "admin" },
      });
      assert.equal(res.status, 422);
      const fields = res.body.error.details.issues.map((i: { field: string }) => i.field).sort();
      assert.deepEqual(fields, ["email", "phone", "role", "yearsOfExperience"]);
      const unknown = res.body.error.details.issues.find((i: { field: string }) => i.field === "role");
      assert.equal(unknown.message, "Unknown field");
    });

    it("422 for an empty body and for wrong types", async () => {
      const empty = await request(api, { method: "POST", headers: ADMIN, body: {} });
      assert.equal(empty.status, 422);
      assert.ok(empty.body.error.details.issues.length >= 7);
      const wrongType = await request(api, { method: "POST", headers: ADMIN, body: { ...newDoctor, yearsOfExperience: "4" } });
      assert.equal(wrongType.status, 422);
      const array = await request(api, { method: "POST", headers: ADMIN, body: [newDoctor] });
      assert.equal(array.status, 422);
    });

    it("409 for a duplicate email or license number", async () => {
      const dupEmail = await request(api, { method: "POST", headers: ADMIN, body: { ...newDoctor, email: "ANA.RIVERA@clinic.example" } });
      assert.equal(dupEmail.status, 409);
      assert.equal(dupEmail.body.error.details.field, "email");
      const dupLicense = await request(api, { method: "POST", headers: ADMIN, body: { ...newDoctor, licenseNumber: "md-10000" } });
      assert.equal(dupLicense.status, 409);
      assert.equal(dupLicense.body.error.details.field, "licenseNumber");
    });

    it("415 for a non-JSON body, 400 for malformed JSON", async () => {
      const form = await request(api, {
        method: "POST",
        headers: { ...ADMIN, "Content-Type": "application/x-www-form-urlencoded" },
        body: "firstName=Test",
      });
      assert.equal(form.status, 415);
      assert.equal(form.body.error.code, "UNSUPPORTED_MEDIA_TYPE");
      const malformed = await request(api, {
        method: "POST",
        headers: { ...ADMIN, "Content-Type": "application/json" },
        body: '{"firstName": ',
      });
      assert.equal(malformed.status, 400);
      assert.equal(malformed.body.error.code, "INVALID_JSON");
    });
  });

  describe("PUT /doctors/:id", () => {
    it("replaces the whole resource; omitted optional fields reset to defaults", async () => {
      const id = await firstDoctorId();
      await request(`${api}/${id}`, { method: "PATCH", headers: ADMIN, body: { internalNotes: "temp", isAcceptingNewPatients: false } });
      const before = (await request(`${api}/${id}`, { headers: ADMIN })).body.data;

      const res = await request(`${api}/${id}`, { method: "PUT", headers: ADMIN, body: newDoctor });
      assert.equal(res.status, 200);
      assert.equal(res.body.data.id, id);
      assert.equal(res.body.data.firstName, "Test");
      assert.equal(res.body.data.internalNotes, null);
      assert.equal(res.body.data.isAcceptingNewPatients, true);
      assert.equal(res.body.data.createdAt, before.createdAt);
    });

    it("422 for a partial body, 404 for an unknown ID, 422 for a bad ID", async () => {
      const id = await firstDoctorId();
      assert.equal((await request(`${api}/${id}`, { method: "PUT", headers: ADMIN, body: { firstName: "Only" } })).status, 422);
      assert.equal((await request(`${api}/${MISSING_ID}`, { method: "PUT", headers: ADMIN, body: newDoctor })).status, 404);
      assert.equal((await request(`${api}/not-a-uuid`, { method: "PUT", headers: ADMIN, body: newDoctor })).status, 422);
    });
  });

  describe("PATCH /doctors/:id", () => {
    it("admin updates only the given fields", async () => {
      const id = await firstDoctorId();
      const before = (await request(`${api}/${id}`, { headers: ADMIN })).body.data;
      const res = await request(`${api}/${id}`, { method: "PATCH", headers: ADMIN, body: { yearsOfExperience: 30 } });
      assert.equal(res.status, 200);
      assert.equal(res.body.data.yearsOfExperience, 30);
      assert.equal(res.body.data.email, before.email);
    });

    it("422 for an empty patch or unknown field", async () => {
      const id = await firstDoctorId();
      const empty = await request(`${api}/${id}`, { method: "PATCH", headers: ADMIN, body: {} });
      assert.equal(empty.status, 422);
      assert.equal(empty.body.error.details.issues[0].message, "Provide at least one field to update");
      assert.equal((await request(`${api}/${id}`, { method: "PATCH", headers: ADMIN, body: { id: MISSING_ID } })).status, 422);
    });

    it("a doctor may edit only their own phone and availability", async () => {
      const id = await firstDoctorId();
      const self = as(id, "doctor");
      const ok = await request(`${api}/${id}`, { method: "PATCH", headers: self, body: { phone: "+15550100999", isAcceptingNewPatients: false } });
      assert.equal(ok.status, 200);
      assert.equal(ok.body.data.phone, "+15550100999");

      const restricted = await request(`${api}/${id}`, { method: "PATCH", headers: self, body: { specialization: "neurology" } });
      assert.equal(restricted.status, 403);
      assert.deepEqual(restricted.body.error.details.disallowedFields, ["specialization"]);

      const other = await request(`${api}/${MISSING_ID}`, { method: "PATCH", headers: self, body: { phone: "+15550100999" } });
      assert.equal(other.status, 403, "ownership is checked before existence, so no 404 leak");

      const upper = await request(`${api}/${id}`, { method: "PATCH", headers: as(id.toUpperCase(), "doctor"), body: { phone: "+15550100998" } });
      assert.equal(upper.status, 200, "IDs compare case-insensitively, like everywhere else");
    });
  });

  describe("DELETE /doctors/:id", () => {
    it("204 with an empty body, then 404", async () => {
      const id = await firstDoctorId();
      const res = await request(`${api}/${id}`, { method: "DELETE", headers: ADMIN });
      assert.equal(res.status, 204);
      assert.equal(res.text, "");
      assert.equal((await request(`${api}/${id}`, { headers: ADMIN })).status, 404);
      assert.equal((await request(`${api}/${id}`, { method: "DELETE", headers: ADMIN })).status, 404);
    });
  });

  describe("HTTP method semantics", () => {
    it("405 with an Allow header for unsupported methods", async () => {
      const collection = await request(api, { method: "PATCH", headers: ADMIN, body: {} });
      assert.equal(collection.status, 405);
      assert.equal(collection.headers.get("allow"), "GET, HEAD, POST");
      assert.equal(collection.body.error.code, "METHOD_NOT_ALLOWED");

      const item = await request(`${api}/${MISSING_ID}`, { method: "POST", headers: ADMIN, body: {} });
      assert.equal(item.status, 405);
      assert.equal(item.headers.get("allow"), "GET, HEAD, PUT, PATCH, DELETE");
    });

    it("HEAD returns headers without a body", async () => {
      const res = await request(api, { method: "HEAD", headers: PATIENT });
      assert.equal(res.status, 200);
      assert.equal(res.text, "");
    });
  });
});

describe("Doctors API (empty store)", () => {
  let server: TestServer;
  before(async () => {
    server = await startTestServer(createApp(config, createDependencies(config)));
  });
  after(() => server.close());

  it("an empty store returns an empty page", async () => {
    const res = await request(`${server.origin}/api/v1/doctors`, { headers: ADMIN });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data, []);
    assert.equal(res.body.pagination.totalPages, 0);
    assert.equal(res.body.pagination.hasNextPage, false);
  });
});
