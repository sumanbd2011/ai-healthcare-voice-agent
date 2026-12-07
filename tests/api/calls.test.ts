import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { captureOutput } from "../helpers/capture-output.js";
import { request, startTestServer, type TestServer } from "../helpers/http.js";

// The most verbose level: a phone number in ANY log line would be caught by the log test below.
process.env["LOG_LEVEL"] = "debug";
const { createApp } = await import("../../src/app.js");
const { loadConfig } = await import("../../src/config/index.js");
const { createDependencies } = await import("../../src/dependencies.js");
const { TwilioWebhookSimulator, fakeSid } = await import("../../src/modules/telephony/simulator/twilio-webhook-simulator.js");
const { readConnectStream } = await import("../../src/modules/telephony/simulator/twiml-reader.js");
const { hashStreamToken } = await import("../../src/modules/telephony/call.service.js");
type AppDependencies = import("../../src/dependencies.js").AppDependencies;
type CallEntity = import("../../src/modules/telephony/call.repository.js").CallEntity;

const ACCOUNT_SID = `AC${"1".repeat(32)}`;
const AUTH_TOKEN = "test-twilio-auth-token-0123456789abcdef";
const PUBLIC_BASE_URL = "https://clinic-test.ngrok-free.app";
const VOICE = "/api/v1/telephony/twilio/voice";
const STATUS = "/api/v1/telephony/twilio/status";
const as = (id: string, roles: string) => ({ "X-Dev-User-Id": id, "X-Dev-User-Roles": roles });
const STAFF = as("reception-1", "staff");
const ADMIN = as("admin-1", "admin");
/** Fictional numbers only. The caller's full number must never appear in a response or a log. */
const CALLER = "+15555550142";
const SHARED_FAMILY_PHONE = "+15555550143";
const UNKNOWN_CALLER = "+15555550144";

let server: TestServer;
let deps: AppDependencies;
let twilio: InstanceType<typeof TwilioWebhookSimulator>;
const changes: CallEntity[] = [];

async function newPatient(firstName: string, phone: string) {
  const at = new Date().toISOString();
  return deps.patientRepository.create({ firstName, lastName: "Caller", dateOfBirth: "1980-05-05", phone, email: null, preferredLanguage: "en", userId: null, createdAt: at, updatedAt: at });
}

const newCall = (from = CALLER) => ({ callSid: fakeSid("CA"), from, to: "+15555550100" });
const api = (path: string, headers: Record<string, string> = STAFF) => request(`${server.origin}/api/v1${path}`, { headers });

before(async () => {
  const config = loadConfig({
    NODE_ENV: "development",
    LOG_LEVEL: "info",
    RATE_LIMIT_MAX_REQUESTS: "100000",
    TWILIO_ACCOUNT_SID: ACCOUNT_SID,
    TWILIO_AUTH_TOKEN: AUTH_TOKEN,
    PUBLIC_BASE_URL,
  });
  deps = createDependencies(config, { callEvents: (call) => changes.push(call) });
  server = await startTestServer(createApp(config, deps));
  twilio = new TwilioWebhookSimulator({ targetBaseUrl: server.origin, publicBaseUrl: PUBLIC_BASE_URL, accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN });
});
after(() => server.close());

describe("Incoming call → <Connect><Stream>", () => {
  it("stores the call and answers TwiML that connects the Media Stream (wss public URL, callId + one-time token)", async () => {
    const call = newCall(UNKNOWN_CALLER);
    const res = await twilio.incomingCall(call, VOICE);
    assert.equal(res.status, 200, res.body);
    const stream = readConnectStream(res.body);
    assert.ok(stream, res.body);
    assert.equal(stream.url, "wss://clinic-test.ngrok-free.app/ws/v1/twilio/media");
    assert.deepEqual(Object.keys(stream.parameters).sort(), ["callId", "streamToken"]);
    assert.match(stream.parameters["streamToken"] ?? "", /^[A-Za-z0-9_-]{43}$/);

    const stored = await deps.callRepository.findByCallSid(call.callSid);
    assert.equal(stored?.id, stream.parameters["callId"]);
    assert.deepEqual([stored?.status, stored?.callerMatch, stored?.patientId], ["ringing", "none", null]);
    // Only the hash is stored: the token from the TwiML works exactly once.
    assert.ok(await deps.callRepository.consumeStreamToken(call.callSid, hashStreamToken(stream.parameters["streamToken"] ?? ""), new Date().toISOString()));
    assert.equal(changes.at(-1)?.callSid, call.callSid, "live listeners are told");
  });

  it("links the caller to a patient only when exactly one patient has that phone", async () => {
    const patient = await newPatient("Single", CALLER);
    await newPatient("Parent", SHARED_FAMILY_PHONE);
    await newPatient("Child", SHARED_FAMILY_PHONE);

    const single = newCall(CALLER);
    await twilio.incomingCall(single, VOICE);
    const linked = await deps.callRepository.findByCallSid(single.callSid);
    assert.deepEqual([linked?.callerMatch, linked?.patientId], ["single", patient.id]);

    const family = newCall(SHARED_FAMILY_PHONE);
    await twilio.incomingCall(family, VOICE);
    const shared = await deps.callRepository.findByCallSid(family.callSid);
    assert.deepEqual([shared?.callerMatch, shared?.patientId], ["multiple", null]);
  });

  it("a retried webhook keeps one call but issues a new token (the first answer may have been lost)", async () => {
    const call = newCall();
    const first = readConnectStream((await twilio.incomingCall(call, VOICE)).body);
    const second = readConnectStream((await twilio.incomingCall(call, VOICE)).body);
    assert.equal(first?.parameters["callId"], second?.parameters["callId"]);
    assert.notEqual(first?.parameters["streamToken"], second?.parameters["streamToken"]);
  });
});

describe("Status callbacks (state machine)", () => {
  it("ringing → in-progress → completed with Twilio's duration; a late 'ringing' changes nothing", async () => {
    const call = newCall();
    await twilio.incomingCall(call, VOICE);
    assert.equal((await twilio.statusChanged(call, STATUS, "in-progress")).status, 204);
    assert.equal((await twilio.statusChanged(call, STATUS, "completed", 42)).status, 204);
    assert.equal((await twilio.statusChanged(call, STATUS, "ringing")).status, 204, "acknowledged, so Twilio does not retry");
    const stored = await deps.callRepository.findByCallSid(call.callSid);
    assert.deepEqual([stored?.status, stored?.durationSeconds], ["completed", 42]);
    assert.notEqual(stored?.answeredAt, null);
  });

  it("a status for an unknown call is acknowledged (204) and stores nothing", async () => {
    const call = newCall();
    assert.equal((await twilio.statusChanged(call, STATUS, "completed", 1)).status, 204);
    assert.equal(await deps.callRepository.findByCallSid(call.callSid), undefined);
  });
});

describe("GET /calls (staff and admins)", () => {
  it("lists calls newest first with MASKED numbers; filters live calls; no-store", async () => {
    const live = newCall();
    await twilio.incomingCall(live, VOICE);
    const ended = newCall();
    await twilio.incomingCall(ended, VOICE);
    await twilio.statusChanged(ended, STATUS, "busy");

    const res = await api("/calls?pageSize=100");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.text.includes(CALLER), false, "the full caller number never leaves the API");
    const first = res.body.data[0];
    assert.equal(first.callSid, ended.callSid, "newest first");
    assert.equal(first.fromMasked, "***0142");
    assert.equal(first.toMasked, "***0100");
    assert.equal(first.active, false);
    assert.equal("fromNumber" in first, false);

    const active = await api("/calls?state=active&pageSize=100");
    assert.ok(active.body.data.some((call: { callSid: string }) => call.callSid === live.callSid));
    assert.ok(active.body.data.every((call: { active: boolean }) => call.active));
    assert.equal(active.body.pagination.pageSize, 100);
  });

  it("GET /calls/:id → the call (masked, with stream stats); unknown → 404; bad id → 422", async () => {
    const call = newCall();
    const callId = readConnectStream((await twilio.incomingCall(call, VOICE)).body)?.parameters["callId"] ?? "";
    const res = await api(`/calls/${callId}`, ADMIN);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.deepEqual(res.body.data.stream, { streamSid: null, startedAt: null, endedAt: null, mediaFrames: 0, audioSeconds: 0 });
    assert.equal(res.body.data.fromMasked, "***0142");
    assert.equal((await api("/calls/6f1d3c8e-2b7a-4c1e-9f00-000000000000")).status, 404);
    assert.equal((await api("/calls/not-a-guid")).status, 422);
  });

  it("doctors and patients get 403; no identity → 401", async () => {
    assert.equal((await api("/calls", as("doc-1", "doctor"))).status, 403);
    assert.equal((await api("/calls", as("pat-1", "patient"))).status, 403);
    assert.equal((await request(`${server.origin}/api/v1/calls`)).status, 401);
  });

  it("validates filters: state, status, instants with offsets, page size", async () => {
    assert.equal((await api("/calls?state=live")).status, 422);
    assert.equal((await api("/calls?status=talking")).status, 422);
    assert.equal((await api("/calls?startedFrom=2026-12-07T09:00:00")).status, 422, "an instant needs an offset or Z");
    assert.equal((await api("/calls?pageSize=101")).status, 422);
    assert.equal((await api("/calls?startedFrom=2026-12-07T00:00:00Z&startedTo=2026-12-08T00:00:00Z")).status, 200);
  });
});

describe("Phone numbers never reach the logs", () => {
  it("a whole call (webhook, statuses, staff reads) logs only masked numbers", async () => {
    const logs = await captureOutput(async () => {
      const call = newCall();
      await twilio.incomingCall(call, VOICE);
      await twilio.statusChanged(call, STATUS, "in-progress");
      await twilio.statusChanged(call, STATUS, "completed", 7);
      await api("/calls");
    });
    assert.match(logs, /Incoming call/);
    assert.match(logs, /\*\*\*0142/);
    assert.equal(logs.includes(CALLER), false);
    assert.equal(logs.includes("5555550142"), false);
    assert.equal(logs.includes("+15555550100"), false);
  });
});
