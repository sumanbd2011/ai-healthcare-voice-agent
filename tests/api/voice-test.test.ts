import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { after, before, describe, it } from "node:test";

import { captureOutput } from "../helpers/capture-output.js";
import { request } from "../helpers/http.js";
import { PRODUCTION_ENV } from "../helpers/production-env.js";
import { asUser, startRealtimeTestServer, type RealtimeTestServer } from "../helpers/realtime-server.js";
import type { TestWsClient } from "../helpers/ws-client.js";

// The most verbose level: a stream token, a ticket or audio in ANY log line would be caught.
process.env["LOG_LEVEL"] = "debug";
const { getLoggableConfig, loadConfig } = await import("../../src/config/index.js");
const { ConfigValidationError } = await import("../../src/config/env-reader.js");
const { TwilioMediaSimulator, MediaUpgradeRefusedError } = await import("../../src/modules/telephony/simulator/twilio-media-simulator.js");
const { CALLER_AUDIO_FIXTURE } = await import("../../src/modules/telephony/simulator/synthetic-audio.js");
const { readTelephoneWav } = await import("../../src/modules/telephony/audio/wav.js");
const { encodeMulaw, toFrames } = await import("../../src/modules/telephony/audio/mulaw.js");
const { VOICE_TEST_MEDIA_PATH } = await import("../../src/modules/telephony/voice-test/voice-test.constants.js");
type MediaStreamSession = import("../../src/modules/telephony/media/media-stream-session.js").MediaStreamSession;
type MediaStreamHandlerFactory = import("../../src/modules/telephony/media/media-stream-session.js").MediaStreamHandlerFactory;

const ACCOUNT_SID = `AC${"4".repeat(32)}`;
const AUTH_TOKEN = "test-twilio-auth-token-voicetest-012345";
const PUBLIC_HOST = "clinic-voicetest.ngrok-free.app";
const TWILIO_ENV = { TWILIO_ACCOUNT_SID: ACCOUNT_SID, TWILIO_AUTH_TOKEN: AUTH_TOKEN, PUBLIC_BASE_URL: `https://${PUBLIC_HOST}`, LOG_LEVEL: "debug" };
const CALLS = "/telephony/voice-test/calls";
const STAFF = asUser("reception-1", "staff");
const DASHBOARD_ORIGIN = "http://localhost:5173";

const audio = readTelephoneWav(await readFile(CALLER_AUDIO_FIXTURE));

interface VoiceTestCall {
  callId: string;
  callSid: string;
  accountSid: string;
  streamToken: string;
  mediaPath: string;
}

let handlerFactory: MediaStreamHandlerFactory | undefined;
let server: RealtimeTestServer;

async function createCall(target = server, headers: Record<string, string> = STAFF): Promise<VoiceTestCall> {
  const res = await request(`${target.api}${CALLS}`, { method: "POST", headers });
  assert.equal(res.status, 201, res.text);
  return res.body.data as VoiceTestCall;
}

/** What the dashboard does: a ticket for this user, then the browser-side "Twilio" on our socket. */
async function openStream(call: VoiceTestCall, { target = server, ticket, headers = { Origin: DASHBOARD_ORIGIN } }: { target?: RealtimeTestServer; ticket?: string; headers?: Record<string, string> } = {}) {
  const issued = ticket ?? (await target.issueTicket("reception-1", "staff"));
  return TwilioMediaSimulator.connect({
    targetUrl: `${target.origin.replace("http:", "ws:")}${call.mediaPath}?ticket=${encodeURIComponent(issued)}`,
    streamUrl: "unused",
    accountSid: call.accountSid,
    authToken: "unused",
    callSid: call.callSid,
    customParameters: { callId: call.callId, streamToken: call.streamToken },
    signatureOverride: "", // a browser has no Twilio signature: the ticket is its credential
    headers,
  });
}

async function refusal(promise: Promise<unknown>): Promise<{ statusCode: number; code: string }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof MediaUpgradeRefusedError) return { statusCode: error.statusCode, code: (JSON.parse(error.body) as { error: { code: string } }).error.code };
    throw error;
  }
  assert.fail("expected the upgrade to be refused");
}

async function liveCalls(): Promise<TestWsClient> {
  const client = await server.connectAs("reception-1", "staff");
  client.send({ type: "subscribe", id: "live", payload: { channel: "calls.live" } });
  await client.next("subscribed");
  return client;
}

async function callUpdate(client: TestWsClient, callSid: string, predicate: (call: Record<string, unknown>) => boolean) {
  for (;;) {
    const message = await client.next("channel.message", 5000);
    const call = message.payload.data.call as Record<string, unknown>;
    if (call["callSid"] === callSid && predicate(call)) return call;
  }
}

before(async () => {
  server = await startRealtimeTestServer({ env: TWILIO_ENV, media: { handlerFactory: (session) => handlerFactory?.(session) } });
});
after(() => server.close());

describe("local voice test: configuration", () => {
  const devConfig = (env: Record<string, string>) => loadConfig({ NODE_ENV: "development", ...env });

  it("DEV_MEDIA_ECHO: on by default in development, off in test, refused in production", () => {
    assert.equal(devConfig({}).telephony.devMediaEcho, true);
    assert.equal(devConfig({ DEV_MEDIA_ECHO: "false" }).telephony.devMediaEcho, false);
    assert.equal(loadConfig({ NODE_ENV: "test" }).telephony.devMediaEcho, false);
    assert.equal(loadConfig({ ...PRODUCTION_ENV }).telephony.devMediaEcho, false);
    assert.throws(
      () => loadConfig({ ...PRODUCTION_ENV, DEV_MEDIA_ECHO: "true" }),
      (error: unknown) => error instanceof ConfigValidationError && error.issues.some((issue) => issue.includes("DEV_MEDIA_ECHO")),
    );
    assert.equal((getLoggableConfig(devConfig({})).telephony as Record<string, unknown>)["devMediaEcho"], true);
  });
});

describe("local voice test: POST /api/v1/telephony/voice-test/calls", () => {
  it("staff: 201 with what Twilio would read from the TwiML; the call is stored like a browser call and broadcast", async () => {
    const live = await liveCalls();
    const res = await request(`${server.api}${CALLS}`, { method: "POST", headers: STAFF });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const call = res.body.data as VoiceTestCall;
    assert.deepEqual(Object.keys(call).sort(), ["accountSid", "callId", "callSid", "mediaPath", "streamToken"]);
    assert.match(call.callSid, /^CA[0-9a-f]{32}$/);
    assert.equal(call.accountSid, ACCOUNT_SID);
    assert.equal(call.mediaPath, VOICE_TEST_MEDIA_PATH);
    assert.ok(call.streamToken.length >= 40);

    const stored = await server.deps.callRepository.findByCallSid(call.callSid);
    assert.equal(stored?.id, call.callId);
    assert.equal(stored?.status, "ringing");
    assert.match(stored?.fromNumber ?? "", /^client:test_[0-9a-f]{20}$/, "a pseudonym, never the user ID");
    assert.equal(stored?.toNumber, "");
    assert.equal(stored?.callerMatch, "none");
    const broadcast = await callUpdate(live, call.callSid, (update) => update["status"] === "ringing");
    assert.equal(broadcast["fromMasked"], "client:***");
  });

  it("admins too; patients and doctors 403; no user 401; only POST (405)", async () => {
    assert.equal((await request(`${server.api}${CALLS}`, { method: "POST", headers: asUser("admin-1", "admin") })).status, 201);
    assert.equal((await request(`${server.api}${CALLS}`, { method: "POST", headers: asUser("patient-1", "patient") })).status, 403);
    assert.equal((await request(`${server.api}${CALLS}`, { method: "POST", headers: asUser("doctor-1", "doctor") })).status, 403);
    assert.equal((await request(`${server.api}${CALLS}`, { method: "POST" })).status, 401);
    assert.equal((await request(`${server.api}${CALLS}`, { headers: STAFF })).status, 405);
  });

  it("through the public tunnel: the ordinary 404", async () => {
    const res = await request(`${server.api}${CALLS}`, { method: "POST", headers: { ...STAFF, "X-Forwarded-For": "203.0.113.7" } });
    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, "ROUTE_NOT_FOUND");
  });
});

describe("local voice test: the Media Stream upgrade", () => {
  it("needs exactly one valid, unused ticket (401), from staff or an admin (403), and an allowed Origin (403)", async () => {
    const call = await createCall();
    const base = `${server.origin.replace("http:", "ws:")}${VOICE_TEST_MEDIA_PATH}`;
    const connect = (url: string, headers: Record<string, string> = {}) =>
      TwilioMediaSimulator.connect({ targetUrl: url, streamUrl: "unused", accountSid: ACCOUNT_SID, authToken: "unused", callSid: call.callSid, customParameters: {}, signatureOverride: "", headers });

    assert.deepEqual(await refusal(connect(base)), { statusCode: 401, code: "UNAUTHORIZED" });
    const [first, second] = [await server.issueTicket("reception-1", "staff"), await server.issueTicket("reception-1", "staff")];
    assert.equal((await refusal(connect(`${base}?ticket=${first}&ticket=${second}`))).statusCode, 401);
    assert.equal((await refusal(connect(`${base}?ticket=rt_not-a-real-ticket`))).statusCode, 401);
    const patientTicket = await server.issueTicket("patient-1", "patient");
    assert.deepEqual(await refusal(connect(`${base}?ticket=${patientTicket}`)), { statusCode: 403, code: "FORBIDDEN" });
    const ticket = await server.issueTicket("reception-1", "staff");
    assert.equal((await refusal(connect(`${base}?ticket=${ticket}`, { Origin: "https://evil.example" }))).statusCode, 403);

    // A ticket works once.
    const used = await server.issueTicket("reception-1", "staff");
    const sim = await openStream(call, { ticket: used });
    await sim.close();
    assert.equal((await refusal(openStream(call, { ticket: used }))).statusCode, 401);
  });

  it("the same-origin page and a client without Origin are allowed", async () => {
    const sameOrigin = await openStream(await createCall(), { headers: { Origin: server.origin } });
    await sameOrigin.close();
    const noOrigin = await openStream(await createCall(), { headers: {} });
    await noOrigin.close();
  });

  it("a Twilio signature does not open it, and its ticket does not open Twilio's path", async () => {
    const call = await createCall();
    const twilioOnly = TwilioMediaSimulator.connect({
      targetUrl: `${server.origin.replace("http:", "ws:")}${VOICE_TEST_MEDIA_PATH}`,
      streamUrl: `wss://${PUBLIC_HOST}${VOICE_TEST_MEDIA_PATH}`,
      accountSid: ACCOUNT_SID,
      authToken: AUTH_TOKEN,
      callSid: call.callSid,
      customParameters: {},
    });
    assert.equal((await refusal(twilioOnly)).statusCode, 401);
    const ticket = await server.issueTicket("reception-1", "staff");
    const onTwilioPath = TwilioMediaSimulator.connect({
      targetUrl: `${server.mediaUrl}?ticket=${ticket}`,
      streamUrl: `wss://${PUBLIC_HOST}/ws/v1/twilio/media`,
      accountSid: ACCOUNT_SID,
      authToken: AUTH_TOKEN,
      callSid: call.callSid,
      customParameters: {},
      signatureOverride: "",
    });
    assert.equal((await refusal(onTwilioPath)).statusCode, 401);
  });

  it("through the public tunnel: 404, before the ticket is even looked at", async () => {
    const ticket = await server.issueTicket("reception-1", "staff");
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(`${server.origin}${VOICE_TEST_MEDIA_PATH}?ticket=${ticket}`, {
        headers: { Host: PUBLIC_HOST, "X-Forwarded-For": "203.0.113.7", Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==" },
      });
      req.on("response", (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("upgrade", (_res, socket) => {
        socket.destroy();
        resolve(101);
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 404);
    // The ticket was never consumed: it still opens the stream from localhost.
    const sim = await openStream(await createCall(), { ticket });
    await sim.close();
  });
});

describe("local voice test: after the upgrade it is a Twilio call", () => {
  it("connected/start/200 media frames/stop → the call is in progress, then completed; broadcasts; nothing sensitive logged", async () => {
    const live = await liveCalls();
    let call: VoiceTestCall | undefined;
    let sessions: MediaStreamSession[] = [];
    let ticket = "";
    const logs = await captureOutput(async () => {
      const seen: MediaStreamSession[] = [];
      handlerFactory = (session) => {
        seen.push(session);
        return undefined;
      };
      call = await createCall();
      ticket = await server.issueTicket("reception-1", "staff");
      const sim = await openStream(call, { ticket });
      const { framesSent, close } = await sim.run(audio);
      assert.equal(framesSent, 200);
      assert.deepEqual(close, { code: 1000, reason: "Stream stopped" });
      await callUpdate(live, call.callSid, (update) => update["status"] === "in-progress");
      await callUpdate(live, call.callSid, (update) => update["status"] === "completed");
      sessions = seen;
    });
    handlerFactory = undefined;
    assert.ok(call !== undefined);
    // The same audio-handler hook a Twilio stream gets (Phase 5's speech-to-text plugs in here).
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.callId, call.callId);
    assert.equal(sessions[0]?.stats.mediaFrames, 200);
    const stored = await server.deps.callRepository.findByCallSid(call.callSid);
    assert.deepEqual([stored?.status, stored?.mediaFrames, stored?.mediaBytes, stored?.answeredAt !== null], ["completed", 200, 32_000, true]);
    for (const secret of [call.streamToken, ticket]) assert.equal(logs.includes(secret), false, "a credential reached the logs");
    for (const frame of toFrames(audio).slice(0, 50)) {
      assert.equal(logs.includes(frame.toString("base64").slice(24, 48)), false, "audio reached the logs");
    }
  });

  it("the stream token is one-time: a second start with it → 1008, like Twilio's path", async () => {
    const call = await createCall();
    const first = await openStream(call);
    await first.run(audio.subarray(0, 1600));
    const again = await openStream(call);
    again.sendConnected();
    again.sendStart();
    assert.equal((await again.closed).code, 1008);
  });

  it("a callId that does not match the token's call → 1008", async () => {
    const [a, b] = [await createCall(), await createCall()];
    const sim = await openStream({ ...a, callId: b.callId });
    sim.sendConnected();
    sim.sendStart();
    assert.equal((await sim.closed).code, 1008);
  });
});

describe("local voice test: the development echo (DEV_MEDIA_ECHO)", () => {
  it("the caller's utterance comes back as media + a mark; the browser's mark echo completes it", async () => {
    const echoServer = await startRealtimeTestServer({ env: { ...TWILIO_ENV, DEV_MEDIA_ECHO: "true", LOG_LEVEL: "error" } });
    try {
      const call = await createCall(echoServer);
      const sim = await openStream(call, { target: echoServer });
      sim.sendConnected();
      sim.sendStart();
      const tone = new Int16Array(8000 * 0.6);
      for (let i = 0; i < tone.length; i += 1) tone[i] = Math.round(8000 * Math.sin((2 * Math.PI * 300 * i) / 8000));
      const speech = toFrames(encodeMulaw(tone));
      const quiet = toFrames(encodeMulaw(new Int16Array(8000)));
      for (const frame of [...speech, ...quiet]) sim.sendMedia(frame);
      // The echo answers with audio and a mark; the simulator echoes the mark, as Twilio does after playback.
      // No event tells us when the mark arrived: poll (bounded; nothing here asserts a duration).
      for (let waited = 0; waited < 5000 && sim.echoedMarks.length === 0; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(sim.inbox.audioFrames >= speech.length, `expected the utterance back, got ${sim.inbox.audioFrames} frames`);
      assert.deepEqual(sim.inbox.marks, ["echo-1"]);
      assert.deepEqual(sim.echoedMarks, ["echo-1"]);
      sim.sendStop();
      await sim.closed;
    } finally {
      await echoServer.close();
    }
  });
});

describe("local voice test: production", () => {
  it("neither the route nor the Media Stream path exists, even with Twilio configured", async () => {
    const production = await startRealtimeTestServer({
      env: { ...PRODUCTION_ENV, ...TWILIO_ENV, LOG_LEVEL: "error", RATE_LIMIT_MAX_REQUESTS: "100000" },
    });
    try {
      assert.equal(production.websockets.voiceTestMedia, null);
      assert.notEqual(production.websockets.twilioMedia, null);
      assert.equal((await request(`${production.api}${CALLS}`, { method: "POST", headers: STAFF })).status, 404);
      const sim = TwilioMediaSimulator.connect({
        targetUrl: `${production.origin.replace("http:", "ws:")}${VOICE_TEST_MEDIA_PATH}?ticket=rt_x`,
        streamUrl: "unused",
        accountSid: ACCOUNT_SID,
        authToken: "unused",
        callSid: `CA${"0".repeat(32)}`,
        customParameters: {},
        signatureOverride: "",
      });
      assert.equal((await refusal(sim)).statusCode, 404);
    } finally {
      await production.close();
    }
  });
});
