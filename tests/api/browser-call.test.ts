import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { request as httpRequest } from "node:http";
import { after, before, describe, it } from "node:test";

import { captureOutput } from "../helpers/capture-output.js";
import { request, startTestServer, type TestServer } from "../helpers/http.js";
import { PRODUCTION_ENV } from "../helpers/production-env.js";

process.env["LOG_LEVEL"] = "debug";
const { createApp } = await import("../../src/app.js");
const { getLoggableConfig, loadConfig } = await import("../../src/config/index.js");
const { ConfigValidationError } = await import("../../src/config/env-reader.js");
const { createDependencies } = await import("../../src/dependencies.js");
const { browserCallIdentity, createVoiceAccessToken } = await import("../../src/modules/telephony/browser-call/voice-access-token.js");
const { TwilioWebhookSimulator, fakeSid } = await import("../../src/modules/telephony/simulator/twilio-webhook-simulator.js");

/** Fictional credentials in Twilio's formats. */
const ACCOUNT_SID = `AC${"1".repeat(32)}`;
const AUTH_TOKEN = "test-twilio-auth-token-0123456789abcdef";
const API_KEY_SID = `SK${"2".repeat(32)}`;
const API_KEY_SECRET = "test-api-key-secret-0123456789abcd";
const TWIML_APP_SID = `AP${"3".repeat(32)}`;
const PUBLIC_HOST = "clinic-test.ngrok-free.app";
const VOICE_SDK_ENV = { TWILIO_API_KEY_SID: API_KEY_SID, TWILIO_API_KEY_SECRET: API_KEY_SECRET, TWILIO_TWIML_APP_SID: TWIML_APP_SID };
const TWILIO_ENV = { TWILIO_ACCOUNT_SID: ACCOUNT_SID, TWILIO_AUTH_TOKEN: AUTH_TOKEN, PUBLIC_BASE_URL: `https://${PUBLIC_HOST}` };
const TOKEN_PATH = "/api/v1/telephony/browser-calls/token";
const as = (id: string, roles: string) => ({ "X-Dev-User-Id": id, "X-Dev-User-Roles": roles });

const devConfig = (env: Record<string, string>) => loadConfig({ NODE_ENV: "development", LOG_LEVEL: "error", RATE_LIMIT_MAX_REQUESTS: "100000", ...env });
const issues = (env: Record<string, string>): string[] => {
  try {
    devConfig(env);
    return [];
  } catch (error) {
    if (error instanceof ConfigValidationError) return [...error.issues];
    throw error;
  }
};

interface DecodedToken {
  header: Record<string, unknown>;
  payload: { jti: string; iss: string; sub: string; iat: number; exp: number; grants: { identity: string; voice: Record<string, unknown> } };
  signatureValid: boolean;
}

function decode(token: string, secret = API_KEY_SECRET): DecodedToken {
  const [header = "", payload = "", signature = ""] = token.split(".");
  const expected = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return {
    header: JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as DecodedToken["header"],
    payload: JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as DecodedToken["payload"],
    signatureValid: signature === expected,
  };
}

describe("browser test calls: configuration", () => {
  it("TWILIO_API_KEY_SID + TWILIO_API_KEY_SECRET + TWILIO_TWIML_APP_SID: all three or none, in Twilio's formats, with a real account", () => {
    assert.equal(devConfig(TWILIO_ENV).telephony.voiceSdk, null);
    assert.deepEqual(devConfig({ ...TWILIO_ENV, ...VOICE_SDK_ENV }).telephony.voiceSdk, { apiKeySid: API_KEY_SID, apiKeySecret: API_KEY_SECRET, twimlAppSid: TWIML_APP_SID });
    assert.ok(issues({ ...TWILIO_ENV, TWILIO_API_KEY_SID: API_KEY_SID }).some((issue) => issue.includes("together")));
    assert.ok(issues({ ...TWILIO_ENV, ...VOICE_SDK_ENV, TWILIO_API_KEY_SID: "SK123" }).some((issue) => issue.includes("TWILIO_API_KEY_SID must be")));
    assert.ok(issues({ ...TWILIO_ENV, ...VOICE_SDK_ENV, TWILIO_TWIML_APP_SID: "AP-nope" }).some((issue) => issue.includes("TWILIO_TWIML_APP_SID must be")));
    assert.ok(issues({ ...TWILIO_ENV, ...VOICE_SDK_ENV, TWILIO_API_KEY_SECRET: "short" }).some((issue) => issue.includes("TWILIO_API_KEY_SECRET")));
    // The development placeholder account cannot back a real token.
    assert.ok(issues(VOICE_SDK_ENV).some((issue) => issue.includes("need TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN")));
  });

  it("the loggable config says only whether it is configured, never the secret", () => {
    const loggable = JSON.stringify(getLoggableConfig(devConfig({ ...TWILIO_ENV, ...VOICE_SDK_ENV })));
    assert.match(loggable, /"browserTestCalls":"configured"/);
    assert.equal(loggable.includes(API_KEY_SECRET), false);
  });
});

describe("browser test calls: the access token", () => {
  const voiceSdk = { apiKeySid: API_KEY_SID, apiKeySecret: API_KEY_SECRET, twimlAppSid: TWIML_APP_SID };

  it("is the JWT twilio-node builds: HS256 + cty twilio-fpa;v=1, iss = API key, sub = account, an outgoing-only Voice grant", () => {
    const issued = createVoiceAccessToken({ accountSid: ACCOUNT_SID, voiceSdk, identity: "test_abc", ttlSeconds: 600, nowSeconds: 1_900_000_000 });
    const { header, payload, signatureValid } = decode(issued.token);
    assert.equal(signatureValid, true);
    assert.deepEqual(header, { typ: "JWT", alg: "HS256", cty: "twilio-fpa;v=1" });
    assert.deepEqual(payload, {
      jti: `${API_KEY_SID}-1900000000`,
      iss: API_KEY_SID,
      sub: ACCOUNT_SID,
      iat: 1_900_000_000,
      exp: 1_900_000_600,
      grants: { identity: "test_abc", voice: { outgoing: { application_sid: TWIML_APP_SID } } },
    });
    assert.equal(issued.expiresAt.toISOString(), new Date(1_900_000_600_000).toISOString());
    assert.equal(decode(issued.token, "another-secret").signatureValid, false);
  });

  it("the identity is a stable pseudonym in Twilio's allowed characters, never the user ID", () => {
    const identity = browserCallIdentity("dev-staff-1");
    assert.match(identity, /^test_[0-9a-f]{20}$/); // letters, digits and "_" only (Twilio Voice rule)
    assert.equal(identity, browserCallIdentity("dev-staff-1"));
    assert.notEqual(identity, browserCallIdentity("dev-admin-1"));
    assert.equal(identity.includes("staff"), false);
  });
});

describe("browser test calls: POST /api/v1/telephony/browser-calls/token", () => {
  let server: TestServer;
  let unconfigured: TestServer;

  before(async () => {
    const config = devConfig({ ...TWILIO_ENV, ...VOICE_SDK_ENV });
    const deps = createDependencies(config);
    server = await startTestServer(createApp(config, deps));
    unconfigured = await startTestServer(createApp(devConfig(TWILIO_ENV)));
  });
  after(async () => {
    await server.close();
    await unconfigured.close();
  });

  const token = (origin: string, headers: Record<string, string>, method = "POST") => request(`${origin}${TOKEN_PATH}`, { method, headers });

  it("staff and admins get a short-lived token (no-store); doctors and patients 403; no identity 401", async () => {
    for (const roles of ["staff", "admin"]) {
      const res = await token(server.origin, as(`dev-${roles}-1`, roles));
      assert.equal(res.status, 200, res.text);
      assert.equal(res.headers.get("cache-control"), "no-store");
      const { token: jwt, identity, expiresAt, ttlSeconds } = res.body.data as { token: string; identity: string; expiresAt: string; ttlSeconds: number };
      assert.equal(ttlSeconds, 600);
      assert.equal(identity, browserCallIdentity(`dev-${roles}-1`));
      const { payload, signatureValid } = decode(jwt);
      assert.equal(signatureValid, true);
      assert.equal(payload.grants.identity, identity);
      assert.equal(payload.exp - payload.iat, 600);
      assert.equal("nbf" in payload, false, "no not-before: clock skew must not refuse a fresh token");
      assert.equal(new Date(payload.exp * 1000).toISOString(), expiresAt);
    }
    assert.equal((await token(server.origin, as("dev-doctor-1", "doctor"))).status, 403);
    assert.equal((await token(server.origin, as("dev-patient-1", "patient"))).status, 403);
    assert.equal((await token(server.origin, {})).status, 401);
    assert.equal((await token(server.origin, as("dev-staff-1", "staff"), "GET")).status, 405);
  });

  it("not set up → 503 SERVICE_UNAVAILABLE naming the settings (never a token)", async () => {
    const res = await token(unconfigured.origin, as("dev-staff-1", "staff"));
    assert.equal(res.status, 503);
    assert.equal(res.body.error.code, "SERVICE_UNAVAILABLE");
    assert.match(res.body.message as string, /TWILIO_API_KEY_SID/);
  });

  it("never through the public tunnel (tunnel guard → the ordinary 404)", async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(`${server.origin}${TOKEN_PATH}`, { method: "POST", headers: { ...as("dev-staff-1", "staff"), Host: PUBLIC_HOST } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 404);
  });

  it("does not exist in production", async () => {
    const config = loadConfig({ ...PRODUCTION_ENV, ...TWILIO_ENV, ...VOICE_SDK_ENV, LOG_LEVEL: "error" });
    const production = await startTestServer(createApp(config, createDependencies(config)));
    try {
      const res = await token(production.origin, { Authorization: "Bearer whatever" });
      assert.equal(res.status, 404);
    } finally {
      await production.close();
    }
  });

  it("the token and the API key secret never reach the logs", async () => {
    let issued = "";
    const logs = await captureOutput(async () => {
      issued = (await token(server.origin, as("dev-staff-1", "staff"))).body.data.token as string;
    });
    assert.match(logs, /Browser test call token issued/);
    assert.ok(issued.length > 100);
    assert.equal(logs.includes(issued), false);
    assert.equal(logs.includes(issued.split(".")[2] ?? "?"), false);
    assert.equal(logs.includes(API_KEY_SECRET), false);
  });
});

describe("browser test calls: Twilio's webhook for a browser call (no account: the simulator)", () => {
  let server: TestServer;
  let twilio: InstanceType<typeof TwilioWebhookSimulator>;

  before(async () => {
    const config = devConfig({ ...TWILIO_ENV, ...VOICE_SDK_ENV });
    server = await startTestServer(createApp(config, createDependencies(config)));
    twilio = new TwilioWebhookSimulator({ targetBaseUrl: server.origin, publicBaseUrl: `https://${PUBLIC_HOST}`, accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN });
  });
  after(() => server.close());

  it("From = client:<identity> and no To → the same TwiML <Connect><Stream> as a phone call; listed as client:***, no patient", async () => {
    const callSid = fakeSid("CA");
    const identity = browserCallIdentity("dev-staff-1");
    const answer = await twilio.post("/api/v1/telephony/twilio/voice", twilio.browserCallParams(callSid, identity, TWIML_APP_SID));
    assert.equal(answer.status, 200, answer.body);
    assert.match(answer.body, /<Connect><Stream url="wss:\/\/clinic-test\.ngrok-free\.app\/ws\/v1\/twilio\/media">/);

    const list = await request(`${server.origin}/api/v1/calls`, { headers: as("dev-staff-1", "staff") });
    const call = (list.body.data as { callSid: string; fromMasked: string; toMasked: string; callerMatch: string; patientId: string | null }[]).find(
      (item) => item.callSid === callSid,
    );
    assert.deepEqual(call && [call.fromMasked, call.toMasked, call.callerMatch, call.patientId], ["client:***", "", "none", null]);
    assert.equal(JSON.stringify(list.body).includes(identity), false);
  });
});
