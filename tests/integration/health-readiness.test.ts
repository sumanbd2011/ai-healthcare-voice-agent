import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { captureOutput } from "../helpers/capture-output.js";
import { request, startTestServer, type TestServer } from "../helpers/http.js";
import { closedPort, integrationEnv, integrationSkip, loadIntegrationConfig, realPassword } from "../helpers/integration.js";

process.env["LOG_LEVEL"] = "debug";
const { createApp } = await import("../../src/app.js");
const { loadConfig } = await import("../../src/config/index.js");
const { createDependencies } = await import("../../src/dependencies.js");
type AppConfig = import("../../src/interfaces/app-config.interface.js").AppConfig;
type AppDependencies = import("../../src/dependencies.js").AppDependencies;

/** A real app wired to SQL Server (Kysely pool included), on a random port. */
async function startApp(appConfig: AppConfig): Promise<{ server: TestServer; deps: AppDependencies }> {
  const deps = createDependencies(appConfig);
  return { server: await startTestServer(createApp(appConfig, deps)), deps };
}

async function stopApp(app: { server: TestServer; deps: AppDependencies } | undefined): Promise<void> {
  if (!app) return;
  await app.server.close();
  await app.deps.database?.destroy(); // same order as server.ts: HTTP first, then the pool
}

describe("Readiness with SQL Server up (VoiceAgentTest)", { skip: integrationSkip }, () => {
  let app: Awaited<ReturnType<typeof startApp>> | undefined;
  before(async () => {
    app = await startApp(loadIntegrationConfig().appConfig);
  });
  after(() => stopApp(app));

  it("GET /health/ready → 200 with the database up", async () => {
    const res = await request(`${app?.server.origin}/api/v1/health/ready`);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.status, "ready");
    assert.equal(res.body.data.checks.database.status, "up");
    assert.ok(res.body.data.checks.database.latencyMs < 2_000);
  });

  it("GET /health and /health/live keep working as before", async () => {
    assert.equal((await request(`${app?.server.origin}/api/v1/health`)).body.data.status, "ok");
    assert.equal((await request(`${app?.server.origin}/api/v1/health/live`)).body.data.status, "alive");
  });
});

describe("Readiness with SQL Server unreachable (wrong port, short timeout)", { skip: integrationSkip }, () => {
  let port: number;
  before(async () => {
    port = await closedPort();
  });

  it("development: 503 with the reason code; liveness stays 200; nothing secret is logged", async () => {
    const { appConfig } = loadIntegrationConfig({ DB_HOST: "127.0.0.1", DB_PORT: String(port), DB_CONNECT_TIMEOUT_MS: "1000" });
    const app = await startApp(appConfig);
    try {
      let body = "";
      const logs = await captureOutput(async () => {
        const res = await request(`${app.server.origin}/api/v1/health/ready`);
        assert.equal(res.status, 503);
        assert.equal(res.body.error.code, "SERVICE_UNAVAILABLE");
        assert.deepEqual(Object.keys(res.body.error.details.checks), ["database"]);
        assert.equal(res.body.error.details.checks.database.status, "down");
        assert.equal(res.body.error.details.checks.database.reason, "CONNECTION_REFUSED");
        body = res.text;
        assert.equal((await request(`${app.server.origin}/api/v1/health/live`)).status, 200, "a DB outage must not restart the container");
      });
      assert.match(logs, /Readiness check failed.*CONNECTION_REFUSED/);
      for (const text of [body, logs]) assert.ok(!text.includes(realPassword()), "password leaked");
    } finally {
      await stopApp(app);
    }
  });

  it("production: 503 that reveals no host, port, database, user, password or driver text", async () => {
    const { settings } = loadIntegrationConfig();
    const prodConfig = loadConfig(
      integrationEnv({
        NODE_ENV: "production",
        CORS_ORIGIN: "https://app.example.com",
        DB_HOST: "127.0.0.1",
        DB_PORT: String(port),
        // Production reads DB_NAME; point it at the TEST database name (it never connects anyway).
        DB_NAME: settings.database,
        DB_ENCRYPT: "true",
        DB_TRUST_SERVER_CERTIFICATE: "false",
        DB_CONNECT_TIMEOUT_MS: "1000",
      }),
    );
    const app = await startApp(prodConfig);
    try {
      const res = await request(`${app.server.origin}/api/v1/health/ready`);
      assert.equal(res.status, 503);
      assert.deepEqual(res.body.error.details.checks.database.status, "down");
      assert.equal("reason" in res.body.error.details.checks.database, false);
      assert.equal(res.body.error.stack, undefined);
      for (const secret of ["127.0.0.1", String(port), settings.database, settings.user, "Failed to connect", "ECONNREFUSED", realPassword()]) {
        assert.ok(!res.text.includes(secret), "the production response leaked connection details");
      }
    } finally {
      await stopApp(app);
    }
  });
});
