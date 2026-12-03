import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { request, startTestServer, type TestServer } from "../helpers/http.js";
import { integrationSkip, loadIntegrationConfig } from "../helpers/integration.js";

process.env["LOG_LEVEL"] = "error";
const { createApp } = await import("../../src/app.js");
const { createDependencies } = await import("../../src/dependencies.js");
const { createMigrator } = await import("../../src/infrastructure/database/migrator.js");
const { SqlServerPatientRepository, SqlServerPhiAccessLogRepository } = await import(
  "../../src/modules/patients/patient.sqlserver.repository.js"
);
type AppDependencies = import("../../src/dependencies.js").AppDependencies;

const STAFF = { "X-Dev-User-Id": "reception-1", "X-Dev-User-Roles": "staff" };
const ADMIN = { "X-Dev-User-Id": "admin-1", "X-Dev-User-Roles": "admin" };
const PATIENT = { firstName: "Nadia", lastName: "Karim", dateOfBirth: "1990-01-31", phone: "+8801711222333", email: "nadia@example.com" };

describe("Patients REST on SQL Server (DATA_PROVIDER=sqlserver, VoiceAgentTest)", { skip: integrationSkip }, () => {
  let server: TestServer;
  let deps: AppDependencies;
  let api: string;

  before(async () => {
    const { appConfig } = loadIntegrationConfig({ RATE_LIMIT_MAX_REQUESTS: "100000" });
    deps = createDependencies(appConfig);
    assert.ok(deps.database !== null);
    assert.ok(deps.patientRepository instanceof SqlServerPatientRepository);
    assert.ok(deps.phiAccessLog instanceof SqlServerPhiAccessLogRepository);
    assert.equal((await createMigrator(deps.database).migrateToLatest()).error, undefined);
    server = await startTestServer(createApp(appConfig, deps));
    api = `${server.origin}/api/v1/patients`;
  });
  beforeEach(async () => {
    await deps.database?.deleteFrom("PhiAccessLog").execute();
    await deps.database?.deleteFrom("Patients").execute();
  });
  after(async () => {
    await server?.close();
    await deps?.database?.deleteFrom("PhiAccessLog").execute();
    await deps?.database?.deleteFrom("Patients").execute();
    await deps?.database?.destroy();
  });

  it("20 parallel creates get 20 distinct MRNs from the SEQUENCE; data is masked; search and lookup work", async () => {
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        request(api, {
          method: "POST",
          headers: STAFF,
          body: { ...PATIENT, firstName: `Nadia${String(index).padStart(2, "0")}`, phone: index < 3 ? "+8801711999999" : PATIENT.phone },
        }),
      ),
    );
    assert.deepEqual([...new Set(responses.map((res) => res.status))], [201]);
    const mrns = responses.map((res) => res.body.data.mrn as string);
    assert.equal(new Set(mrns).size, 20);
    assert.ok(mrns.every((mrn) => /^MRN-\d{6,}$/.test(mrn)));
    assert.equal(responses[0]?.body.data.dateOfBirth, "1990-**-**");

    const family = await request(`${api}/lookup?phone=%2B8801711999999`, { headers: STAFF });
    assert.deepEqual(family.body.data.map((p: { firstName: string }) => p.firstName), ["Nadia00", "Nadia01", "Nadia02"]);
    const byMrn = await request(`${api}?search=${mrns[5]}`, { headers: STAFF });
    assert.equal(byMrn.body.pagination.totalRecords, 1);
  });

  it("reveal writes one dbo.PhiAccessLog row (who, what, when; no value); DATE round-trips exactly", async () => {
    const created = (await request(api, { method: "POST", headers: STAFF, body: PATIENT })).body.data;
    const revealed = await request(`${api}/${created.id}/reveal`, { method: "POST", headers: STAFF, body: { field: "dateOfBirth" } });
    assert.deepEqual(revealed.body.data, { field: "dateOfBirth", value: "1990-01-31" });

    const rows = await deps.database?.selectFrom("PhiAccessLog").selectAll().execute();
    assert.equal(rows?.length, 1);
    assert.equal(rows?.[0]?.Field, "dateOfBirth");
    assert.equal(rows?.[0]?.ActorId, "reception-1");
    assert.ok(!JSON.stringify(rows).includes("1990-01-31"), "no value in the audit row");

    const history = await request(`${api}/${created.id}/access-log`, { headers: ADMIN });
    assert.equal(history.body.data[0]?.actorId, "reception-1");
  });

  it("ETag/If-Match and the one-login-per-record rule are enforced by the database", async () => {
    const first = await request(api, { method: "POST", headers: STAFF, body: { ...PATIENT, userId: "pt-nadia" } });
    const etag = first.headers.get("etag") ?? "";
    const id = first.body.data.id;
    const patch = (language: string) =>
      request(`${api}/${id}`, { method: "PATCH", headers: { ...STAFF, "If-Match": etag }, body: { preferredLanguage: language } });
    assert.equal((await patch("en")).status, 200);
    assert.equal((await patch("es")).status, 412);

    const duplicate = await request(api, { method: "POST", headers: STAFF, body: { ...PATIENT, userId: "pt-nadia" } });
    assert.equal(duplicate.status, 409);
    assert.deepEqual(duplicate.body.error.details, { field: "userId" });
    const mine = await request(`${api}/me`, { headers: { "X-Dev-User-Id": "pt-nadia", "X-Dev-User-Roles": "patient" } });
    assert.equal(mine.body.data.id, id);
  });
});
