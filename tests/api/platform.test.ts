import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { request, startTestServer, type TestServer } from "../helpers/http.js";
import { PRODUCTION_DB_ENV } from "../helpers/production-env.js";

process.env["LOG_LEVEL"] = "error";
const { createApp } = await import("../../src/app.js");
const { loadConfig } = await import("../../src/config/index.js");
const { ConfigValidationError } = await import("../../src/config/env-reader.js");
const { DEV_WEBHOOK_SIGNING_SECRET } = await import("../../src/constants/app.js");
const { createDependencies } = await import("../../src/dependencies.js");
const { DisabledAuthProvider, MockAuthProvider } = await import("../../src/services/auth/auth-providers.js");
const { signWebhookPayload } = await import("../../src/modules/webhooks/hmac-signature.verifier.js");

const devConfig = loadConfig({ NODE_ENV: "development", LOG_LEVEL: "error", RATE_LIMIT_MAX_REQUESTS: "100000" });
const PROD_SECRET = "prod-like-secret-for-tests-0123456789abcdef";
const prodEnv = { NODE_ENV: "production", CORS_ORIGIN: "https://app.example.com", LOG_LEVEL: "error", ...PRODUCTION_DB_ENV };

describe("Request ID / correlation ID", () => {
  let server: TestServer;
  before(async () => {
    server = await startTestServer(createApp(devConfig));
  });
  after(() => server.close());

  it("generates an ID and returns it in the header and in error bodies", async () => {
    const res = await request(`${server.origin}/api/v1/nope`);
    const id = res.headers.get("x-request-id");
    assert.match(id ?? "", /^[0-9a-f-]{36}$/);
    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, "ROUTE_NOT_FOUND");
    assert.equal(res.body.error.requestId, id);
  });

  it("propagates a well-formed incoming ID and replaces a malformed one", async () => {
    const kept = await request(`${server.origin}/api/v1/health`, { headers: { "X-Request-Id": "upstream-trace-1234" } });
    assert.equal(kept.headers.get("x-request-id"), "upstream-trace-1234");
    const replaced = await request(`${server.origin}/api/v1/health`, { headers: { "X-Request-Id": "bad id <script>" } });
    assert.notEqual(replaced.headers.get("x-request-id"), "bad id <script>");
  });

  it("gives every request its own ID", async () => {
    const ids = await Promise.all(
      Array.from({ length: 5 }, async () => (await request(`${server.origin}/api/v1/health`)).headers.get("x-request-id")),
    );
    assert.equal(new Set(ids).size, 5);
  });
});

describe("Security headers, CORS and body limits", () => {
  let server: TestServer;
  before(async () => {
    server = await startTestServer(createApp(devConfig));
  });
  after(() => server.close());

  it("keeps Helmet headers", async () => {
    const res = await request(`${server.origin}/api/v1/health`);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.ok(res.headers.get("content-security-policy"));
    assert.equal(res.headers.get("x-powered-by"), null);
  });

  it("CORS allows the configured origin, exposes correlation/rate-limit headers and allows dev auth headers", async () => {
    const res = await request(`${server.origin}/api/v1/health`, { headers: { Origin: "http://localhost:5173" } });
    assert.equal(res.headers.get("access-control-allow-origin"), "http://localhost:5173");
    assert.match(res.headers.get("access-control-expose-headers") ?? "", /X-Request-Id/);

    const preflight = await request(`${server.origin}/api/v1/doctors`, {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:5173", "Access-Control-Request-Method": "PATCH", "Access-Control-Request-Headers": "x-dev-user-id" },
    });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /X-Dev-User-Id/);

    const other = await request(`${server.origin}/api/v1/health`, { headers: { Origin: "https://evil.example" } });
    assert.equal(other.headers.get("access-control-allow-origin"), null);
  });

  it("413 for a JSON body over the 1 MB limit", async () => {
    const res = await request(`${server.origin}/api/v1/doctors`, {
      method: "POST",
      headers: { "X-Dev-User-Id": "a1", "X-Dev-User-Roles": "admin" },
      body: { firstName: "x".repeat(1024 * 1024 + 10) },
    });
    assert.equal(res.status, 413);
    assert.equal(res.body.error.code, "PAYLOAD_TOO_LARGE");
  });
});

describe("Rate limiting", () => {
  let server: TestServer;
  before(async () => {
    const config = loadConfig({ NODE_ENV: "development", LOG_LEVEL: "error", RATE_LIMIT_MAX_REQUESTS: "3", RATE_LIMIT_WINDOW_MS: "60000" });
    server = await startTestServer(createApp(config));
  });
  after(() => server.close());

  it("allows maxRequests per window, then answers 429 with Retry-After", async () => {
    const headers = { "X-Dev-User-Id": "p1", "X-Dev-User-Roles": "patient" };
    const remaining: (string | null)[] = [];
    for (let i = 0; i < 3; i += 1) {
      const res = await request(`${server.origin}/api/v1/doctors`, { headers });
      assert.equal(res.status, 200);
      remaining.push(res.headers.get("ratelimit-remaining"));
    }
    assert.deepEqual(remaining, ["2", "1", "0"]);

    const limited = await request(`${server.origin}/api/v1/doctors`, { headers });
    assert.equal(limited.status, 429);
    assert.equal(limited.body.error.code, "TOO_MANY_REQUESTS");
    assert.equal(limited.headers.get("ratelimit-limit"), "3");
    const retryAfter = Number(limited.headers.get("retry-after"));
    assert.ok(retryAfter >= 1 && retryAfter <= 60, `Retry-After was ${retryAfter}`);
  });

  it("does not rate-limit health checks", async () => {
    for (let i = 0; i < 6; i += 1) {
      assert.equal((await request(`${server.origin}/api/v1/health`)).status, 200);
    }
  });
});

describe("API docs (development)", () => {
  let server: TestServer;
  before(async () => {
    server = await startTestServer(createApp(devConfig));
  });
  after(() => server.close());

  it("serves an OpenAPI 3.1 document generated from the Zod schemas", async () => {
    const res = await request(`${server.origin}/api/v1/docs/openapi.json`);
    assert.equal(res.status, 200);
    assert.equal(res.body.openapi, "3.1.0");
    assert.deepEqual(Object.keys(res.body.paths).sort(), [
      "/appointments",
      "/appointments/{id}",
      "/appointments/{id}/cancel",
      "/calls",
      "/calls/{id}",
      "/calls/{id}/transcript",
      "/chat/rooms",
      "/chat/rooms/{id}",
      "/chat/rooms/{id}/members",
      "/chat/rooms/{id}/messages",
      "/dashboard/summary",
      "/doctors",
      "/doctors/{id}",
      "/doctors/{id}/availability",
      "/doctors/{id}/availability/intervals",
      "/doctors/{id}/slots",
      "/doctors/{id}/time-off",
      "/doctors/{id}/time-off/{timeOffId}",
      "/health",
      "/health/live",
      "/health/ready",
      "/info",
      "/me",
      "/patients",
      "/patients/lookup",
      "/patients/me",
      "/patients/{id}",
      "/patients/{id}/access-log",
      "/patients/{id}/reveal",
      "/realtime/tickets",
      "/settings/clinic",
      "/telephony/browser-calls/token",
      "/telephony/twilio/status",
      "/telephony/twilio/voice",
      "/telephony/voice-test/calls",
      "/webhooks/{provider}",
    ]);
    const schemas = res.body.components.schemas;
    for (const name of [
      "CreateDoctorRequest",
      "PatchDoctorRequest",
      "DoctorResponse",
      "ValidationErrorResponse",
      "Pagination",
      "InternalWebhookEvent",
      "CreateChatRoomRequest",
      "ChatRoomResponse",
      "ChatHistoryResponse",
      "CreatePatientRequest",
      "PatientResponse",
      "PatientFieldRevealResponse",
      "PhiAccessEntry",
      "WeeklyHours",
      "PutDoctorScheduleRequest",
      "DoctorScheduleResponse",
      "CreateTimeOffRequest",
      "TimeOffResponse",
      "AvailabilityIntervalsResponse",
      "ClinicSettingsResponse",
      "BookAppointmentRequest",
      "RescheduleAppointmentRequest",
      "AppointmentResponse",
      "SlotsResponse",
      "MeResponse",
      "DashboardSummaryResponse",
      "WorkingDoctor",
      "HealthStatus",
      "AppInfo",
      "LivenessStatus",
      "ReadinessStatus",
    ]) {
      assert.ok(schemas[name], name);
    }
    assert.equal(schemas.CreateDoctorRequest.additionalProperties, false, "strict DTO documented");
    const pageSize = res.body.paths["/doctors"].get.parameters.find((p: { name: string }) => p.name === "pageSize");
    assert.equal(pageSize.schema.maximum, 100);
    assert.equal(JSON.stringify(res.body).includes("$defs"), false);
  });

  it("serves Swagger UI", async () => {
    const res = await request(`${server.origin}/api/v1/docs/`);
    assert.equal(res.status, 200);
    assert.match(res.text, /swagger-ui/);
    assert.equal((await request(`${server.origin}/api/v1/docs/swagger-ui-init.js`)).status, 200);
  });
});

describe("Production restrictions", () => {
  let server: TestServer;
  let origin: string;
  const prodConfig = loadConfig({ ...prodEnv, WEBHOOK_SIGNING_SECRET: PROD_SECRET });

  before(async () => {
    const deps = createDependencies(prodConfig, {
      webhookHandlers: new Map([["call.started", async () => Promise.reject(new Error("secret internal detail"))]]),
    });
    server = await startTestServer(createApp(prodConfig, deps));
    origin = server.origin;
  });
  after(() => server.close());

  it("does not expose docs or diagnostics", async () => {
    assert.equal((await request(`${origin}/api/v1/docs/openapi.json`)).status, 404);
    assert.equal((await request(`${origin}/api/v1/docs/`)).status, 404);
    assert.equal((await request(`${origin}/api/v1/diagnostics/event-loop`)).status, 404);
  });

  it("defaults to disabled auth: mock headers are ignored (fail closed)", async () => {
    assert.equal(prodConfig.auth.mode, "disabled");
    assert.ok(createDependencies(prodConfig).authProvider instanceof DisabledAuthProvider);
    const res = await request(`${origin}/api/v1/doctors`, { headers: { "X-Dev-User-Id": "a1", "X-Dev-User-Roles": "admin" } });
    assert.equal(res.status, 401);
  });

  it("MockAuthProvider refuses to be constructed in production", () => {
    assert.throws(() => new MockAuthProvider(prodConfig), /never be used in production/);
  });

  it("hides internal error details and stack traces", async () => {
    const raw = JSON.stringify({ id: "evt_prod_1", type: "call.started", occurredAt: new Date().toISOString() });
    const ts = Math.floor(Date.now() / 1000);
    const res = await request(`${origin}/api/v1/webhooks/internal`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Webhook-Timestamp": String(ts), "X-Webhook-Signature": signWebhookPayload(PROD_SECRET, ts, raw) },
      body: raw,
    });
    assert.equal(res.status, 500);
    assert.equal(res.body.error.stack, undefined);
    assert.equal(res.text.includes("secret internal detail"), false);
  });

  it("disables the internal webhook provider when no signing secret is configured", async () => {
    const noSecret = loadConfig(prodEnv);
    assert.equal(noSecret.webhooks.signingSecret, null);
    const app = await startTestServer(createApp(noSecret));
    try {
      const res = await request(`${app.origin}/api/v1/webhooks/internal`, { method: "POST", body: {} });
      assert.equal(res.status, 404);
    } finally {
      await app.close();
    }
  });
});

describe("Configuration validation", () => {
  const issuesOf = (env: Record<string, string>): string => {
    try {
      loadConfig(env);
    } catch (error) {
      assert.ok(error instanceof ConfigValidationError);
      return error.message;
    }
    assert.fail("expected loadConfig to throw");
  };

  it("CLINIC_TIMEZONE: defaults to Asia/Dhaka, accepts IANA zones in canonical spelling, rejects offsets and unknown zones", () => {
    const zoneOf = (value?: string) =>
      loadConfig({ NODE_ENV: "development", ...(value === undefined ? {} : { CLINIC_TIMEZONE: value }) }).clinic.timeZone;
    assert.equal(zoneOf(), "Asia/Dhaka");
    assert.equal(zoneOf("America/New_York"), "America/New_York");
    assert.equal(zoneOf("america/new_york"), "America/New_York");
    assert.equal(zoneOf("UTC"), "UTC");
    assert.equal(zoneOf("Europe/London"), "Europe/London");
    // ICU's canonical name for a linked alias.
    assert.equal(zoneOf("America/Argentina/Buenos_Aires"), "America/Buenos_Aires");
    for (const bad of ["+06:00", "GMT+6", "Mars/Olympus_Mons", "Asia/Dhaka; DROP", "EST"]) {
      assert.match(issuesOf({ NODE_ENV: "development", CLINIC_TIMEZONE: bad }), /CLINIC_TIMEZONE must be an IANA time zone/, bad);
    }
  });

  it("rejects mock auth, http origins and the dev webhook secret in production", () => {
    assert.match(issuesOf({ ...prodEnv, AUTH_MODE: "mock" }), /AUTH_MODE=mock/);
    assert.match(issuesOf({ ...prodEnv, CORS_ORIGIN: "http://app.example.com" }), /https:\/\//);
    assert.match(issuesOf({ ...prodEnv, WEBHOOK_SIGNING_SECRET: DEV_WEBHOOK_SIGNING_SECRET }), /development placeholder/);
  });

  it("rejects short secrets without echoing them", () => {
    const message = issuesOf({ NODE_ENV: "development", WEBHOOK_SIGNING_SECRET: "short-secret-value" });
    assert.match(message, /WEBHOOK_SIGNING_SECRET/);
    assert.equal(message.includes("short-secret-value"), false);
  });

  it("validates numeric ranges", () => {
    assert.match(issuesOf({ NODE_ENV: "development", RATE_LIMIT_MAX_REQUESTS: "0" }), /RATE_LIMIT_MAX_REQUESTS/);
    assert.match(issuesOf({ NODE_ENV: "development", RATE_LIMIT_WINDOW_MS: "abc" }), /RATE_LIMIT_WINDOW_MS/);
    assert.match(issuesOf({ NODE_ENV: "development", TRUST_PROXY_HOPS: "99" }), /TRUST_PROXY_HOPS/);
    assert.match(issuesOf({ NODE_ENV: "development", AUTH_MODE: "root" }), /AUTH_MODE/);
  });

  it("uses safe defaults", () => {
    assert.equal(devConfig.auth.mode, "mock");
    assert.equal(loadConfig({ NODE_ENV: "development" }).rateLimit.maxRequests, 100);
    assert.equal(devConfig.server.trustProxyHops, 0);
  });
});
