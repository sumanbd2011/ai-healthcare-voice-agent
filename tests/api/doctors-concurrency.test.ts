import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";

import { request, startTestServer, type TestServer } from "../helpers/http.js";

process.env["LOG_LEVEL"] = "error";
const { createApp } = await import("../../src/app.js");
const { loadConfig } = await import("../../src/config/index.js");
const { createDependencies } = await import("../../src/dependencies.js");
const { seedDoctors } = await import("../../src/modules/doctors/doctor.seed.js");

const config = loadConfig({ NODE_ENV: "development", LOG_LEVEL: "error", RATE_LIMIT_MAX_REQUESTS: "100000" });

const ADMIN = { "X-Dev-User-Id": "admin-1", "X-Dev-User-Roles": "admin" };
const MISSING_ID = "6f1d3c8e-2b7a-4c1e-9f00-000000000000";
const STRONG_ETAG = /^"[0-9A-F]{16}"$/;

const newDoctor = {
  firstName: "Test",
  lastName: "Doctor",
  email: "test.doctor@clinic.example",
  phone: "+15550199999",
  specialization: "neurology",
  licenseNumber: "MD-77777",
  yearsOfExperience: 4,
};

describe("Doctors API: ETag and If-Match (optimistic concurrency)", () => {
  let server: TestServer;
  let api: string;

  beforeEach(async () => {
    await server?.close();
    const deps = createDependencies(config);
    await seedDoctors(deps.doctorRepository);
    server = await startTestServer(createApp(config, deps));
    api = `${server.origin}/api/v1/doctors`;
  });
  after(() => server.close());

  /** The first doctor's URL and its current ETag. */
  async function firstDoctor(): Promise<{ url: string; etag: string }> {
    const { body } = await request(`${api}?pageSize=1`, { headers: ADMIN });
    const url = `${api}/${body.data[0].id}`;
    const res = await request(url, { headers: ADMIN });
    return { url, etag: res.headers.get("etag") ?? "" };
  }

  const patch = (url: string, body: unknown, ifMatch?: string) =>
    request(url, { method: "PATCH", headers: { ...ADMIN, ...(ifMatch === undefined ? {} : { "If-Match": ifMatch }) }, body });

  it("GET, POST, PUT and PATCH return a strong ETag that changes after every write", async () => {
    const created = await request(api, { method: "POST", headers: ADMIN, body: newDoctor });
    assert.equal(created.status, 201);
    const etag1 = created.headers.get("etag") ?? "";
    assert.match(etag1, STRONG_ETAG);

    const url = `${server.origin}${created.headers.get("location")}`;
    assert.equal((await request(url, { headers: ADMIN })).headers.get("etag"), etag1, "GET returns the same version");

    const patched = await patch(url, { yearsOfExperience: 5 });
    const etag2 = patched.headers.get("etag") ?? "";
    assert.match(etag2, STRONG_ETAG);
    assert.notEqual(etag2, etag1);

    const replaced = await request(url, { method: "PUT", headers: ADMIN, body: newDoctor });
    const etag3 = replaced.headers.get("etag") ?? "";
    assert.match(etag3, STRONG_ETAG);
    assert.notEqual(etag3, etag2);
  });

  it("If-Match with the current ETag → 200; with an old one → 412 and nothing changes", async () => {
    const { url, etag } = await firstDoctor();
    const ok = await patch(url, { yearsOfExperience: 31 }, etag);
    assert.equal(ok.status, 200);

    const stale = await patch(url, { yearsOfExperience: 69 }, etag);
    assert.equal(stale.status, 412);
    assert.equal(stale.body.success, false);
    assert.equal(stale.body.error.code, "PRECONDITION_FAILED");
    assert.equal((await request(url, { headers: ADMIN })).body.data.yearsOfExperience, 31);

    const staleReplace = await request(url, { method: "PUT", headers: { ...ADMIN, "If-Match": etag }, body: newDoctor });
    assert.equal(staleReplace.status, 412);
  });

  it("412 wins over a 409: a stale client must reload before anything else", async () => {
    const { url, etag } = await firstDoctor();
    await patch(url, { yearsOfExperience: 2 });
    const res = await patch(url, { email: "ben.okafor@clinic.example" }, etag);
    assert.equal(res.status, 412);
  });

  it('If-Match: * and a list containing the current ETag both match', async () => {
    const { url, etag } = await firstDoctor();
    assert.equal((await patch(url, { yearsOfExperience: 40 }, "*")).status, 200);
    const current = (await request(url, { headers: ADMIN })).headers.get("etag") ?? "";
    assert.equal((await patch(url, { yearsOfExperience: 41 }, `${etag}, ${current}`)).status, 200);
  });

  it("a weak ETag never matches (If-Match uses strong comparison) → 412", async () => {
    const { url, etag } = await firstDoctor();
    assert.equal((await patch(url, { yearsOfExperience: 3 }, `W/${etag}`)).status, 412);
  });

  it("a malformed If-Match → 400 BAD_REQUEST", async () => {
    const { url } = await firstDoctor();
    for (const header of ["no-quotes", '"unterminated', '"a" junk']) {
      const res = await patch(url, { yearsOfExperience: 3 }, header);
      assert.equal(res.status, 400, header);
      assert.equal(res.body.error.code, "BAD_REQUEST");
    }
  });

  it("DELETE with a stale ETag → 412 and the doctor stays; with the current one → 204", async () => {
    const { url, etag } = await firstDoctor();
    await patch(url, { yearsOfExperience: 9 });
    const stale = await request(url, { method: "DELETE", headers: { ...ADMIN, "If-Match": etag } });
    assert.equal(stale.status, 412);
    assert.equal((await request(url, { headers: ADMIN })).status, 200);

    const current = (await request(url, { headers: ADMIN })).headers.get("etag") ?? "";
    assert.equal((await request(url, { method: "DELETE", headers: { ...ADMIN, "If-Match": current } })).status, 204);
  });

  it("If-Match on a missing doctor is still 404 (preconditions don't hide a missing resource)", async () => {
    const res = await patch(`${api}/${MISSING_ID}`, { yearsOfExperience: 3 }, '"0000000000000001"');
    assert.equal(res.status, 404);
    const del = await request(`${api}/${MISSING_ID}`, { method: "DELETE", headers: { ...ADMIN, "If-Match": "*" } });
    assert.equal(del.status, 404);
  });

  it("without If-Match, writes work exactly as before (last write wins)", async () => {
    const { url } = await firstDoctor();
    assert.equal((await patch(url, { yearsOfExperience: 1 })).status, 200);
    assert.equal((await patch(url, { yearsOfExperience: 2 })).status, 200);
  });

  it("CORS: browsers may send If-Match and read ETag", async () => {
    const preflight = await request(api, {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:5173", "Access-Control-Request-Method": "PATCH", "Access-Control-Request-Headers": "if-match" },
    });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /If-Match/);
    assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /If-None-Match/);

    const res = await request(api, { headers: { ...ADMIN, Origin: "http://localhost:5173" } });
    assert.match(res.headers.get("access-control-expose-headers") ?? "", /ETag/);
  });

  it("IDs in any GUID format are accepted; non-GUIDs keep the same 422", async () => {
    // NEWSEQUENTIALID-style GUID (no RFC version digit): valid format, just not found here.
    assert.equal((await request(`${api}/b5a3e7f0-1c2d-ef11-8a4b-00155d012345`, { headers: ADMIN })).status, 404);
    const invalid = await request(`${api}/not-a-guid`, { headers: ADMIN });
    assert.equal(invalid.status, 422);
    assert.equal(invalid.body.error.details.issues[0].message, "id must be a valid UUID");
  });
});
