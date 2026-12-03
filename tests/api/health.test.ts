import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { request, startTestServer, type TestServer } from "../helpers/http.js";
import { PRODUCTION_ENV } from "../helpers/production-env.js";

process.env["LOG_LEVEL"] = "error";
const { createApp } = await import("../../src/app.js");
const { loadConfig } = await import("../../src/config/index.js");
const { createDependencies } = await import("../../src/dependencies.js");
type HealthCheck = import("../../src/interfaces/system.interface.js").HealthCheck;

const devConfig = loadConfig({ NODE_ENV: "development", LOG_LEVEL: "error" });

/** A fake dependency whose state the test controls, counting how often it is checked. */
function fakeDatabase() {
  const state = { healthy: true, checks: 0 };
  const healthCheck: HealthCheck = {
    name: "database",
    check: async () => {
      state.checks += 1;
      if (!state.healthy) throw new Error("Failed to connect to sql-prod-01.internal:1433 as voice_agent_app");
    },
    describeFailure: () => "CONNECTION_REFUSED",
  };
  return { state, healthCheck };
}

describe("Health probes (memory provider)", () => {
  let server: TestServer;
  before(async () => {
    server = await startTestServer(createApp(devConfig));
  });
  after(() => server.close());

  it("GET /health is unchanged (backward compatible)", async () => {
    const res = await request(`${server.origin}/api/v1/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body.data).sort(), ["environment", "name", "status", "timestamp", "uptimeSeconds"]);
    assert.equal(res.body.data.status, "ok");
  });

  it("GET /health/live reports the process as alive", async () => {
    const res = await request(`${server.origin}/api/v1/health/live`);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.status, "alive");
    assert.equal(typeof res.body.data.uptimeSeconds, "number");
  });

  it("GET /health/ready is ready with no external dependencies", async () => {
    const res = await request(`${server.origin}/api/v1/health/ready`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data, { status: "ready", checks: {} });
  });
});

describe("Health probes with a dependency (development)", () => {
  const db = fakeDatabase();
  let server: TestServer;
  before(async () => {
    server = await startTestServer(createApp(devConfig, createDependencies(devConfig, { healthChecks: [db.healthCheck] })));
  });
  after(() => server.close());

  it("ready → 200 with per-dependency status and latency", async () => {
    db.state.healthy = true;
    const res = await request(`${server.origin}/api/v1/health/ready`);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.checks.database.status, "up");
    assert.equal(typeof res.body.data.checks.database.latencyMs, "number");
  });

  it("dependency down → 503 SERVICE_UNAVAILABLE with a reason code (development only)", async () => {
    db.state.healthy = false;
    const res = await request(`${server.origin}/api/v1/health/ready`);
    assert.equal(res.status, 503);
    assert.equal(res.body.success, false);
    assert.equal(res.body.error.code, "SERVICE_UNAVAILABLE");
    assert.equal(res.body.error.details.checks.database.status, "down");
    assert.equal(res.body.error.details.checks.database.reason, "CONNECTION_REFUSED");
    assert.ok(!res.text.includes("sql-prod-01"), "driver text never reaches the response");
  });

  it("liveness and the legacy /health never touch the dependency (even while it is down)", async () => {
    db.state.healthy = false;
    const before = db.state.checks;
    assert.equal((await request(`${server.origin}/api/v1/health/live`)).status, 200);
    assert.equal((await request(`${server.origin}/api/v1/health`)).status, 200);
    assert.equal(db.state.checks, before);
  });
});

describe("Health probes (production)", () => {
  const db = fakeDatabase();
  let server: TestServer;
  before(async () => {
    const prodConfig = loadConfig({ ...PRODUCTION_ENV, LOG_LEVEL: "error" });
    server = await startTestServer(createApp(prodConfig, createDependencies(prodConfig, { healthChecks: [db.healthCheck] })));
  });
  after(() => server.close());

  it("503 shows only which dependency is down: no reason, host, user, driver text or stack", async () => {
    db.state.healthy = false;
    const res = await request(`${server.origin}/api/v1/health/ready`);
    assert.equal(res.status, 503);
    assert.equal(res.body.error.details.checks.database.status, "down");
    assert.equal("reason" in res.body.error.details.checks.database, false);
    assert.equal(res.body.error.stack, undefined);
    for (const secret of ["sql-prod-01", "1433", "voice_agent_app", "Failed to connect", "sql.invalid", "placeholder-password"]) {
      assert.ok(!res.text.includes(secret), `response must not contain ${secret}`);
    }
  });

  it("200 again as soon as the dependency recovers", async () => {
    db.state.healthy = true;
    assert.equal((await request(`${server.origin}/api/v1/health/ready`)).status, 200);
  });
});

describe("Health probes are exempt from rate limiting", () => {
  let server: TestServer;
  before(async () => {
    server = await startTestServer(createApp(loadConfig({ NODE_ENV: "development", LOG_LEVEL: "error", RATE_LIMIT_MAX_REQUESTS: "1" })));
  });
  after(() => server.close());

  it("orchestrators can poll /health/live and /health/ready as often as they like", async () => {
    for (let i = 0; i < 4; i += 1) {
      assert.equal((await request(`${server.origin}/api/v1/health/live`)).status, 200);
      assert.equal((await request(`${server.origin}/api/v1/health/ready`)).status, 200);
    }
    assert.equal((await request(`${server.origin}/api/v1/info`)).status, 200);
    assert.equal((await request(`${server.origin}/api/v1/info`)).status, 429, "other routes are still limited");
  });
});
