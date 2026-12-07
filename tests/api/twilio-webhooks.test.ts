import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { request, startTestServer, type TestServer } from "../helpers/http.js";
import { PRODUCTION_ENV } from "../helpers/production-env.js";

process.env["LOG_LEVEL"] = "error";
const { createApp } = await import("../../src/app.js");
const { loadConfig } = await import("../../src/config/index.js");
const { ConfigValidationError } = await import("../../src/config/env-reader.js");
const { createDependencies } = await import("../../src/dependencies.js");
const { twilioSignature } = await import("../../src/modules/telephony/twilio-signature.js");
const { TwilioWebhookSimulator, fakeSid } = await import("../../src/modules/telephony/simulator/twilio-webhook-simulator.js");
const { DEV_TWILIO_ACCOUNT_SID, DEV_TWILIO_AUTH_TOKEN } = await import("../../src/constants/app.js");

const ACCOUNT_SID = `AC${"1".repeat(32)}`;
const AUTH_TOKEN = "test-twilio-auth-token-0123456789abcdef";
/** What ngrok would give us: Twilio calls (and signs) this public URL. */
const PUBLIC_BASE_URL = "https://clinic-test.ngrok-free.app";
const VOICE = "/api/v1/telephony/twilio/voice";
const STATUS = "/api/v1/telephony/twilio/status";
/** Fictional numbers (555-01xx is reserved for fiction). */
const CALL = () => ({ callSid: fakeSid("CA"), from: "+15555550123", to: "+15555550100" });

function appWith(env: Record<string, string>) {
  const config = loadConfig({ NODE_ENV: "development", LOG_LEVEL: "error", RATE_LIMIT_MAX_REQUESTS: "100000", ...env });
  return startTestServer(createApp(config, createDependencies(config)));
}

describe("Twilio webhooks: X-Twilio-Signature over the public URL (behind a proxy like ngrok)", () => {
  let server: TestServer;
  let twilio: InstanceType<typeof TwilioWebhookSimulator>;

  before(async () => {
    server = await appWith({ TWILIO_ACCOUNT_SID: ACCOUNT_SID, TWILIO_AUTH_TOKEN: AUTH_TOKEN, PUBLIC_BASE_URL, TRUST_PROXY_HOPS: "1" });
    twilio = new TwilioWebhookSimulator({ targetBaseUrl: server.origin, publicBaseUrl: PUBLIC_BASE_URL, accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN });
  });
  after(() => server.close());

  /** A raw form POST to the local server with whatever signature and headers a test wants. */
  const rawPost = (path: string, body: string, headers: Record<string, string>) =>
    request(`${server.origin}${path}`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers }, body });
  const formOf = (params: Record<string, string>) => new URLSearchParams(params).toString();

  it("a correctly signed incoming call (signed for the PUBLIC URL, received on localhost) → 200 TwiML", async () => {
    const res = await twilio.incomingCall(CALL(), VOICE);
    assert.equal(res.status, 200, res.body);
    assert.match(res.contentType, /^text\/xml/);
    assert.match(res.body, /^<\?xml version="1.0" encoding="UTF-8"\?><Response>/);
  });

  it("status callbacks are verified the same way → 204", async () => {
    const res = await twilio.statusChanged(CALL(), STATUS, "completed", 42);
    assert.equal(res.status, 204, res.body);
  });

  it("a tampered body → 401 (the signature covers every parameter)", async () => {
    const params = twilio.incomingCallParams(CALL());
    const signature = twilioSignature(AUTH_TOKEN, `${PUBLIC_BASE_URL}${VOICE}`, Object.entries(params));
    const tampered = await rawPost(VOICE, formOf({ ...params, From: "+15555550199" }), { "X-Twilio-Signature": signature });
    assert.equal(tampered.status, 401);
    assert.equal(tampered.body.error.code, "INVALID_SIGNATURE");
    const added = await rawPost(VOICE, formOf({ ...params, Digits: "1" }), { "X-Twilio-Signature": signature });
    assert.equal(added.status, 401);
    assert.equal((await rawPost(VOICE, formOf(params), { "X-Twilio-Signature": signature })).status, 200, "untampered control");
  });

  it("a tampered URL → 401: a query string the signature did not cover", async () => {
    const params = twilio.incomingCallParams(CALL());
    const signature = twilioSignature(AUTH_TOKEN, `${PUBLIC_BASE_URL}${VOICE}`, Object.entries(params));
    const res = await rawPost(`${VOICE}?clinic=other`, formOf(params), { "X-Twilio-Signature": signature });
    assert.equal(res.status, 401);
  });

  it("a signed query string is part of the URL: signed → 200", async () => {
    const params = twilio.incomingCallParams(CALL());
    const signature = twilioSignature(AUTH_TOKEN, `${PUBLIC_BASE_URL}${VOICE}?clinic=main`, Object.entries(params));
    assert.equal((await rawPost(`${VOICE}?clinic=main`, formOf(params), { "X-Twilio-Signature": signature })).status, 200);
  });

  it("proxy headers are never trusted: a signature for the host named in a forged X-Forwarded-Host → 401", async () => {
    const params = twilio.incomingCallParams(CALL());
    const forged = twilioSignature(AUTH_TOKEN, `https://evil.example${VOICE}`, Object.entries(params));
    const res = await rawPost(VOICE, formOf(params), { "X-Twilio-Signature": forged, "X-Forwarded-Host": "evil.example", "X-Forwarded-Proto": "https" });
    assert.equal(res.status, 401);
  });

  it("the local URL the request arrived on is not what Twilio signed → 401 (the classic ngrok mistake)", async () => {
    const params = twilio.incomingCallParams(CALL());
    const local = twilioSignature(AUTH_TOKEN, `${server.origin}${VOICE}`, Object.entries(params));
    assert.equal((await rawPost(VOICE, formOf(params), { "X-Twilio-Signature": local })).status, 401);
  });

  it("another Auth Token, or no signature header → 401", async () => {
    const params = twilio.incomingCallParams(CALL());
    const wrongToken = twilioSignature("another-account-token-0123456789abcdef", `${PUBLIC_BASE_URL}${VOICE}`, Object.entries(params));
    assert.equal((await rawPost(VOICE, formOf(params), { "X-Twilio-Signature": wrongToken })).status, 401);
    assert.equal((await rawPost(VOICE, formOf(params), {})).status, 401);
  });

  it("a validly signed webhook for ANOTHER Twilio account → 403", async () => {
    const res = await twilio.post(VOICE, { ...twilio.incomingCallParams(CALL()), AccountSid: `AC${"2".repeat(32)}` });
    assert.equal(res.status, 403);
  });

  it("signed but malformed parameters → 422; not form-urlencoded → 415; GET → 405", async () => {
    const res = await twilio.post(VOICE, { ...twilio.incomingCallParams(CALL()), CallSid: "not-a-call-sid" });
    assert.equal(res.status, 422);
    assert.equal(JSON.parse(res.body).error.details.issues[0].field, "CallSid");
    const json = await request(`${server.origin}${VOICE}`, { method: "POST", body: { CallSid: "x" } });
    assert.equal(json.status, 415);
    assert.equal((await request(`${server.origin}${VOICE}`)).status, 405);
  });
});

describe("Twilio configuration", () => {
  const issuesOf = (env: Record<string, string>): string => {
    try {
      loadConfig(env);
    } catch (error) {
      assert.ok(error instanceof ConfigValidationError);
      return error.message;
    }
    assert.fail("expected loadConfig to throw");
  };

  it("development without settings uses fictional placeholders and this server as the public URL", () => {
    const { telephony } = loadConfig({ NODE_ENV: "development", PORT: "3456" });
    assert.deepEqual(telephony.twilio, { accountSid: DEV_TWILIO_ACCOUNT_SID, authToken: DEV_TWILIO_AUTH_TOKEN });
    assert.equal(telephony.publicBaseUrl, "http://localhost:3456");
  });

  it("production without Twilio settings = Twilio disabled → the webhook path is 404", async () => {
    const config = loadConfig({ ...PRODUCTION_ENV, LOG_LEVEL: "error" });
    assert.equal(config.telephony.twilio, null);
    const server = await startTestServer(createApp(config, createDependencies(config)));
    try {
      const res = await request(`${server.origin}${VOICE}`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "a=1" });
      assert.equal(res.status, 404);
    } finally {
      await server.close();
    }
  });

  it("production rejects the placeholders and a missing or non-https PUBLIC_BASE_URL; secrets are never echoed", () => {
    assert.match(issuesOf({ ...PRODUCTION_ENV, TWILIO_ACCOUNT_SID: DEV_TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN: DEV_TWILIO_AUTH_TOKEN, PUBLIC_BASE_URL: "https://x.example" }), /development placeholders/);
    assert.match(issuesOf({ ...PRODUCTION_ENV, TWILIO_ACCOUNT_SID: ACCOUNT_SID, TWILIO_AUTH_TOKEN: AUTH_TOKEN }), /PUBLIC_BASE_URL is required/);
    const message = issuesOf({ ...PRODUCTION_ENV, TWILIO_ACCOUNT_SID: ACCOUNT_SID, TWILIO_AUTH_TOKEN: AUTH_TOKEN, PUBLIC_BASE_URL: "http://x.example" });
    assert.match(message, /must start with https/);
    assert.equal(message.includes(AUTH_TOKEN), false);
    assert.ok(loadConfig({ ...PRODUCTION_ENV, TWILIO_ACCOUNT_SID: ACCOUNT_SID, TWILIO_AUTH_TOKEN: AUTH_TOKEN, PUBLIC_BASE_URL: "https://x.example" }).telephony.twilio);
  });

  it("needs both or neither of SID and token, a well-formed SID, a 32+ char token and an origin-only PUBLIC_BASE_URL", () => {
    assert.match(issuesOf({ NODE_ENV: "development", TWILIO_ACCOUNT_SID: ACCOUNT_SID }), /together/);
    assert.match(issuesOf({ NODE_ENV: "development", TWILIO_AUTH_TOKEN: AUTH_TOKEN }), /together/);
    assert.match(issuesOf({ NODE_ENV: "development", TWILIO_ACCOUNT_SID: "AC123", TWILIO_AUTH_TOKEN: AUTH_TOKEN }), /TWILIO_ACCOUNT_SID must be/);
    const short = issuesOf({ NODE_ENV: "development", TWILIO_ACCOUNT_SID: ACCOUNT_SID, TWILIO_AUTH_TOKEN: "short-token-value" });
    assert.match(short, /TWILIO_AUTH_TOKEN must be at least 32/);
    assert.equal(short.includes("short-token-value"), false);
    assert.match(issuesOf({ NODE_ENV: "development", PUBLIC_BASE_URL: "https://x.example/api" }), /PUBLIC_BASE_URL must be an origin/);
  });
});
