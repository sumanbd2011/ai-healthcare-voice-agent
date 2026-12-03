import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { captureOutput } from "../helpers/capture-output.js";
import { request, startTestServer, type TestServer } from "../helpers/http.js";
import { integrationSkip, loadIntegrationConfig } from "../helpers/integration.js";

process.env["LOG_LEVEL"] = "error";
const { createApp } = await import("../../src/app.js");
const { createDependencies } = await import("../../src/dependencies.js");
const { createMigrator } = await import("../../src/infrastructure/database/migrator.js");
const { SqlServerDoctorRepository } = await import("../../src/modules/doctors/doctor.sqlserver.repository.js");
type AppDependencies = import("../../src/dependencies.js").AppDependencies;
type DoctorRepository = import("../../src/modules/doctors/doctor.repository.js").DoctorRepository;
type NewDoctor = import("../../src/modules/doctors/doctor.repository.js").NewDoctor;

const ADMIN = { "X-Dev-User-Id": "admin-1", "X-Dev-User-Roles": "admin" };
const PATIENT = { "X-Dev-User-Id": "patient-1", "X-Dev-User-Roles": "patient" };
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let counter = 0;
function doctorBody(overrides: Record<string, unknown> = {}) {
  counter += 1;
  return {
    firstName: "Ana",
    lastName: "Rivera",
    email: `api.${counter}@clinic.example`,
    phone: "+15550100123",
    specialization: "cardiology",
    licenseNumber: `API-${String(counter).padStart(5, "0")}`,
    yearsOfExperience: 12,
    ...overrides,
  };
}

describe("Doctors API on SQL Server (DATA_PROVIDER=sqlserver, VoiceAgentTest)", { skip: integrationSkip }, () => {
  let server: TestServer;
  let deps: AppDependencies;
  let api: string;

  before(async () => {
    const { appConfig } = loadIntegrationConfig({ RATE_LIMIT_MAX_REQUESTS: "100000" });
    deps = createDependencies(appConfig);
    assert.ok(deps.database !== null);
    assert.ok(deps.doctorRepository instanceof SqlServerDoctorRepository, "the composition root picked SQL Server");
    const { error } = await createMigrator(deps.database).migrateToLatest();
    assert.equal(error, undefined);
    server = await startTestServer(createApp(appConfig, deps));
    api = `${server.origin}/api/v1/doctors`;
  });
  beforeEach(async () => {
    await deps.database?.deleteFrom("Doctors").execute();
  });
  after(async () => {
    await server?.close();
    await deps?.database?.deleteFrom("Doctors").execute();
    await deps?.database?.destroy();
  });

  it("full CRUD over HTTP, with GUID ids and an ETag that tracks ROWVERSION", async () => {
    const created = await request(api, { method: "POST", headers: ADMIN, body: doctorBody({ email: "Mixed.Case@Clinic.Example" }) });
    assert.equal(created.status, 201);
    const id: string = created.body.data.id;
    assert.match(id, GUID);
    assert.equal(created.body.data.email, "mixed.case@clinic.example");
    const etag = created.headers.get("etag") ?? "";
    assert.match(etag, /^"[0-9A-F]{16}"$/);

    const url = `${server.origin}${created.headers.get("location")}`;
    const read = await request(url, { headers: PATIENT });
    assert.equal(read.status, 200);
    assert.equal(read.body.data.id, id);
    assert.equal(read.headers.get("etag"), etag);
    assert.equal("licenseNumber" in read.body.data, false, "the DTO still hides admin fields");

    const patched = await request(url, { method: "PATCH", headers: { ...ADMIN, "If-Match": etag }, body: { yearsOfExperience: 13 } });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.data.yearsOfExperience, 13);
    assert.notEqual(patched.headers.get("etag"), etag);

    const stale = await request(url, { method: "PATCH", headers: { ...ADMIN, "If-Match": etag }, body: { yearsOfExperience: 69 } });
    assert.equal(stale.status, 412);
    assert.equal(stale.body.error.code, "PRECONDITION_FAILED");

    const replaced = await request(url, { method: "PUT", headers: { ...ADMIN, "If-Match": "*" }, body: doctorBody({ firstName: "Bea" }) });
    assert.equal(replaced.status, 200);
    assert.equal(replaced.body.data.firstName, "Bea");
    assert.equal(replaced.body.data.createdAt, created.body.data.createdAt);

    const list = await request(`${api}?search=bea`, { headers: PATIENT });
    assert.equal(list.body.pagination.totalRecords, 1);

    assert.equal((await request(url, { method: "DELETE", headers: { ...ADMIN, "If-Match": etag } })).status, 412);
    assert.equal((await request(url, { method: "DELETE", headers: ADMIN })).status, 204);
    assert.equal((await request(url, { headers: ADMIN })).status, 404);
    // An uppercase id addresses the same (now missing) row.
    assert.equal((await request(`${api}/${id.toUpperCase()}`, { headers: ADMIN })).status, 404);
  });

  it("paging, filtering and sorting run in SQL", async () => {
    for (const [lastName, years] of [["Brown", 10], ["Adams", 3], ["Diaz", 25], ["Clark", 7], ["Evans", 15]] as const) {
      assert.equal((await request(api, { method: "POST", headers: ADMIN, body: doctorBody({ lastName, yearsOfExperience: years }) })).status, 201);
    }
    const page = await request(`${api}?page=2&pageSize=2&sortBy=yearsOfExperience&sortOrder=desc`, { headers: PATIENT });
    assert.deepEqual(page.body.data.map((d: { lastName: string }) => d.lastName), ["Brown", "Clark"]);
    assert.deepEqual(page.body.pagination, {
      currentPage: 2,
      pageSize: 2,
      totalRecords: 5,
      totalPages: 3,
      hasNextPage: true,
      hasPreviousPage: true,
    });
  });

  it("10 parallel POSTs with one email → exactly 1 × 201 and 9 × 409 {field: email} (the UNIQUE constraint decides)", async () => {
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => request(api, { method: "POST", headers: ADMIN, body: doctorBody({ email: "race@clinic.example" }) })),
    );
    const statuses = responses.map((res) => res.status).sort();
    assert.deepEqual(statuses, [201, 409, 409, 409, 409, 409, 409, 409, 409, 409]);
    for (const res of responses.filter((r) => r.status === 409)) {
      assert.equal(res.body.error.code, "CONFLICT");
      assert.equal(res.body.error.details.field, "email");
    }
    const list = await request(`${api}?search=race@`, { headers: ADMIN });
    assert.equal(list.body.pagination.totalRecords, 1);
  });

  it("search treats % as a literal character", async () => {
    await request(api, { method: "POST", headers: ADMIN, body: doctorBody({ lastName: "Fifty%Off" }) });
    await request(api, { method: "POST", headers: ADMIN, body: doctorBody({ lastName: "Plain" }) });
    const res = await request(`${api}?search=${encodeURIComponent("%")}`, { headers: PATIENT });
    assert.deepEqual(res.body.data.map((d: { lastName: string }) => d.lastName), ["Fifty%Off"]);
  });
});

describe("Unexpected SQL errors never leak data (VoiceAgentTest)", { skip: integrationSkip }, () => {
  it("a 500 caused by SQL Server reveals no SQL text or values in the response or the log", async () => {
    const { appConfig } = loadIntegrationConfig({ RATE_LIMIT_MAX_REQUESTS: "100000" });
    const deps = createDependencies(appConfig);
    assert.ok(deps.database !== null);
    // Sabotage create(): a last name longer than the NVARCHAR(100) column makes SQL Server fail
    // with "String or binary data would be truncated ... Truncated value: '<the name>'".
    const real = new SqlServerDoctorRepository(deps.database);
    const sabotaged: DoctorRepository = {
      findById: (id) => real.findById(id),
      findPage: (query) => real.findPage(query),
      findByEmail: (email) => real.findByEmail(email),
      findByLicenseNumber: (licenseNumber) => real.findByLicenseNumber(licenseNumber),
      create: (input: NewDoctor) => real.create({ ...input, lastName: `${input.lastName}${"x".repeat(100)}` }),
      update: (id, changes, versions) => real.update(id, changes, versions),
      delete: (id, versions) => real.delete(id, versions),
    };
    const server = await startTestServer(createApp(appConfig, { ...deps, doctorRepository: sabotaged }));
    try {
      let text = "";
      const logs = await captureOutput(async () => {
        const res = await request(`${server.origin}/api/v1/doctors`, {
          method: "POST",
          headers: ADMIN,
          body: doctorBody({ lastName: "Secretname" }),
        });
        assert.equal(res.status, 500);
        assert.equal(res.body.error.code, "INTERNAL_SERVER_ERROR");
        text = res.text;
      });
      assert.match(logs, /Database query failed: UNKNOWN.*SQL error (2628|8152)/);
      for (const output of [text, logs]) {
        for (const leaked of ["Secretname", "Truncated", "truncated", "dbo.Doctors", "LastName"]) {
          assert.ok(!output.includes(leaked), `leaked "${leaked}"`);
        }
      }
    } finally {
      await server.close();
      await deps.database.deleteFrom("Doctors").execute();
      await deps.database.destroy();
    }
  });
});
