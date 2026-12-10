import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, describe, it } from "node:test";

import { captureOutput } from "../helpers/capture-output.js";
import { request } from "../helpers/http.js";
import { PRODUCTION_ENV } from "../helpers/production-env.js";
import { startRealtimeTestServer, type RealtimeTestServer } from "../helpers/realtime-server.js";
import type { TestWsClient, WsMessage } from "../helpers/ws-client.js";

// The most verbose level: audio, a phone number or a token in ANY log line would be caught.
process.env["LOG_LEVEL"] = "debug";
const { TwilioWebhookSimulator, fakeSid } = await import("../../src/modules/telephony/simulator/twilio-webhook-simulator.js");
const { TwilioMediaSimulator, MediaUpgradeRefusedError } = await import("../../src/modules/telephony/simulator/twilio-media-simulator.js");
const { readConnectStream } = await import("../../src/modules/telephony/simulator/twiml-reader.js");
const { CALLER_AUDIO_FIXTURE } = await import("../../src/modules/telephony/simulator/synthetic-audio.js");
const { readTelephoneWav } = await import("../../src/modules/telephony/audio/wav.js");
const { toFrames } = await import("../../src/modules/telephony/audio/mulaw.js");
type MediaStreamSession = import("../../src/modules/telephony/media/media-stream-session.js").MediaStreamSession;
type MediaStreamHandlerFactory = import("../../src/modules/telephony/media/media-stream-session.js").MediaStreamHandlerFactory;
type TwilioMediaSimulatorOptions = import("../../src/modules/telephony/simulator/twilio-media-simulator.js").TwilioMediaSimulatorOptions;
type TwilioMediaSimulatorInstance = Awaited<ReturnType<typeof TwilioMediaSimulator.connect>>;

const ACCOUNT_SID = `AC${"2".repeat(32)}`;
const AUTH_TOKEN = "test-twilio-auth-token-media-0123456789";
/** The proxy case: Twilio connects to (and signs) the public wss:// URL; the socket reaches 127.0.0.1. */
const PUBLIC_BASE_URL = "https://clinic-media.ngrok-free.app";
const VOICE = "/api/v1/telephony/twilio/voice";
const STATUS = "/api/v1/telephony/twilio/status";
/** Fictional numbers only; neither may ever appear in a log line or a broadcast. */
const CALLER = "+15555550161";
const CLINIC = "+15555550100";
const TWILIO_ENV = { TWILIO_ACCOUNT_SID: ACCOUNT_SID, TWILIO_AUTH_TOKEN: AUTH_TOKEN, PUBLIC_BASE_URL, LOG_LEVEL: "debug" };

const audio = readTelephoneWav(await readFile(CALLER_AUDIO_FIXTURE));

/** Each test may plug in its own audio consumer (what Phase 5's speech-to-text will be). */
let handlerFactory: MediaStreamHandlerFactory | undefined;
let server: RealtimeTestServer;
let webhooks: InstanceType<typeof TwilioWebhookSimulator>;

async function startServer(env: Record<string, string> = {}, media: Parameters<typeof startRealtimeTestServer>[0] = {}) {
  return startRealtimeTestServer({
    env: { ...TWILIO_ENV, ...env },
    ...(media.overrides === undefined ? {} : { overrides: media.overrides }),
    media: { handlerFactory: (session) => handlerFactory?.(session), ...media.media },
  });
}

/** Twilio's incoming-call webhook → our TwiML → the <Stream> Twilio would open. */
async function placeCall(target = server) {
  const call = { callSid: fakeSid("CA"), from: CALLER, to: CLINIC };
  const hooks = new TwilioWebhookSimulator({ targetBaseUrl: target.origin, publicBaseUrl: PUBLIC_BASE_URL, accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN });
  const answer = await hooks.incomingCall(call, VOICE);
  assert.equal(answer.status, 200);
  const stream = readConnectStream(answer.body);
  assert.ok(stream !== null, "the TwiML connects a stream");
  return { call, stream };
}

type PlacedCall = Awaited<ReturnType<typeof placeCall>>;

function openStream({ call, stream }: PlacedCall, extra: Partial<TwilioMediaSimulatorOptions> = {}, target = server) {
  return TwilioMediaSimulator.connect({
    targetUrl: target.mediaUrl,
    streamUrl: stream.url,
    accountSid: ACCOUNT_SID,
    authToken: AUTH_TOKEN,
    callSid: call.callSid,
    customParameters: stream.parameters,
    ...extra,
  });
}

async function refusal(promise: Promise<unknown>): Promise<{ statusCode: number; body: { error: { code: string } } }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof MediaUpgradeRefusedError) return { statusCode: error.statusCode, body: JSON.parse(error.body) as { error: { code: string } } };
    throw error;
  }
  assert.fail("expected the upgrade to be refused");
}

/** A staff dashboard listening on calls.live. */
async function liveCalls(target = server): Promise<TestWsClient> {
  const client = await target.connectAs("reception-1", "staff");
  client.send({ type: "subscribe", id: "live", payload: { channel: "calls.live" } });
  await client.next("subscribed");
  return client;
}

/** Waits for the call.updated broadcast of `callSid` matching `predicate` (event-driven, no sleeps). */
async function callUpdate(client: TestWsClient, callSid: string, predicate: (call: Record<string, unknown>) => boolean, seen: WsMessage[] = []) {
  for (;;) {
    const message = await client.next("channel.message", 5000);
    seen.push(message);
    const call = message.payload.data.call as Record<string, unknown>;
    if (call["callSid"] === callSid && predicate(call)) return call;
  }
}

const record = (callSid: string) => server.deps.callRepository.findByCallSid(callSid);

before(async () => {
  server = await startServer();
  webhooks = new TwilioWebhookSimulator({ targetBaseUrl: server.origin, publicBaseUrl: PUBLIC_BASE_URL, accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN });
});
after(() => server.close());

describe("Media Streams: a whole simulated call", () => {
  it("webhook → TwiML → signed WebSocket → connected/start/200 media frames/stop → call completed, live updates masked, nothing sensitive logged", async () => {
    const live = await liveCalls();
    const broadcasts: WsMessage[] = [];
    let placed: PlacedCall | undefined;
    let sim: TwilioMediaSimulatorInstance | undefined;
    const logs = await captureOutput(async () => {
      placed = await placeCall();
      sim = await openStream(placed);
      await callUpdate(live, placed.call.callSid, (call) => call["status"] === "ringing", broadcasts);
      const { framesSent, close } = await sim.run(audio);
      assert.equal(framesSent, 200);
      assert.deepEqual(close, { code: 1000, reason: "Stream stopped" });
      await callUpdate(live, placed.call.callSid, (call) => call["status"] === "completed", broadcasts);
      const final = await webhooks.statusChanged(placed.call, STATUS, "completed", 4);
      assert.equal(final.status, 204);
    });
    assert.ok(placed !== undefined && sim !== undefined);

    const res = await request(`${server.api}/calls?state=ended`, { headers: { "X-Dev-User-Id": "reception-1", "X-Dev-User-Roles": "staff" } });
    const listed = (res.body.data as { callSid: string; status: string; durationSeconds: number; stream: Record<string, unknown> }[]).find(
      (call) => call.callSid === placed?.call.callSid,
    );
    assert.deepEqual(
      [listed?.status, listed?.durationSeconds, listed?.stream["streamSid"], listed?.stream["mediaFrames"], listed?.stream["audioSeconds"]],
      ["completed", 4, sim.streamSid, 200, 4],
    );
    const stored = await record(placed.call.callSid);
    assert.deepEqual([stored?.mediaFrames, stored?.mediaBytes, stored?.answeredAt !== null, stored?.streamEndedAt !== null], [200, 32_000, true, true]);

    // The dashboard saw the call ring, go live and end, with masked numbers only.
    const statuses = broadcasts.map((message) => message.payload.data.call.status as string);
    assert.deepEqual([...new Set(statuses)], ["ringing", "in-progress", "completed"]);
    const broadcastText = JSON.stringify(broadcasts);
    assert.match(broadcastText, /"fromMasked":"\*\*\*0161"/);
    assert.equal(broadcastText.includes("5555550161"), false);

    assert.match(logs, /Media Stream signature verified/);
    assert.match(logs, /Media Stream started/);
    assert.match(logs, /Media Stream ended/);
    assert.match(logs, /"mediaFrames":200/);
    for (const secret of ["5555550161", "5555550100", placed.stream.parameters["streamToken"] ?? "?"]) {
      assert.equal(logs.includes(secret), false, "no phone number or stream token in the logs");
    }
    // No audio: no frame's Base64 (any 24-character piece of one) appears in the logs.
    for (const frame of toFrames(audio).filter((_, index) => index % 20 === 1)) {
      assert.equal(logs.includes(frame.toString("base64").slice(24, 48)), false, "no audio in the logs");
    }
    await live.dispose();
  });
});

describe("Media Streams: the upgrade is checked before a WebSocket exists", () => {
  it("no signature or a wrong one → 401; the call is untouched", async () => {
    const placed = await placeCall();
    assert.equal((await refusal(openStream(placed, { signatureOverride: "" }))).statusCode, 401);
    const wrong = await refusal(openStream(placed, { signatureOverride: "bm90IGEgcmVhbCBzaWduYXR1cmU=" }));
    assert.deepEqual([wrong.statusCode, wrong.body.error.code], [401, "INVALID_SIGNATURE"]);
    assert.equal((await record(placed.call.callSid))?.streamSid, null);
  });

  it("behind a proxy, a signature over the LOCAL URL is refused (only the public wss URL counts)", async () => {
    const placed = await placeCall();
    const local = await refusal(openStream(placed, { streamUrl: server.mediaUrl }));
    assert.equal(local.statusCode, 401);
    // Forged forwarding headers change nothing: the public URL comes from PUBLIC_BASE_URL only.
    const forged = await refusal(openStream(placed, { streamUrl: server.mediaUrl, headers: { "X-Forwarded-Host": "127.0.0.1", "X-Forwarded-Proto": "ws" } }));
    assert.equal(forged.statusCode, 401);
  });

  it("the https:// and trailing-slash spellings Twilio may sign are accepted", async () => {
    for (const spelling of [`${PUBLIC_BASE_URL}/ws/v1/twilio/media`, `${PUBLIC_BASE_URL.replace("https:", "wss:")}/ws/v1/twilio/media/`]) {
      const placed = await placeCall();
      const sim = await openStream(placed, { streamUrl: spelling });
      await sim.run(audio.subarray(0, 320));
    }
  });

  it("a browser (any Origin) → 403; an unknown path → 404", async () => {
    const placed = await placeCall();
    assert.equal((await refusal(openStream(placed, { headers: { Origin: "https://evil.example" } }))).statusCode, 403);
    const unknown = await refusal(openStream(placed, { targetUrl: server.mediaUrl.replace("/media", "/mediax") }));
    assert.deepEqual([unknown.statusCode, unknown.body.error.code], [404, "ROUTE_NOT_FOUND"]);
  });

  it("over capacity (TWILIO_MEDIA_MAX_STREAMS) → 503 with Retry-After", async () => {
    const small = await startServer({ TWILIO_MEDIA_MAX_STREAMS: "1" });
    try {
      const first = await openStream(await placeCall(small), {}, small);
      const second = await refusal(openStream(await placeCall(small), {}, small));
      assert.deepEqual([second.statusCode, second.body.error.code], [503, "SERVICE_UNAVAILABLE"]);
      await first.close();
    } finally {
      await small.close();
    }
  });

  it("production without Twilio settings: the Media Streams path does not exist (404)", async () => {
    const production = await startRealtimeTestServer({ env: { ...PRODUCTION_ENV, LOG_LEVEL: "error", RATE_LIMIT_MAX_REQUESTS: "100000" } });
    try {
      assert.equal(production.websockets.twilioMedia, null);
      const placed: PlacedCall = { call: { callSid: fakeSid("CA"), from: CALLER, to: CLINIC }, stream: { url: `${PUBLIC_BASE_URL}/ws/v1/twilio/media`, parameters: {} } };
      assert.equal((await refusal(openStream(placed, {}, production))).statusCode, 404);
    } finally {
      await production.close();
    }
  });
});

describe("Media Streams: start must carry the one-time stream token", () => {
  it("a wrong token → 1008; the call stays ringing", async () => {
    const placed = await placeCall();
    const sim = await openStream(placed, { customParameters: { ...placed.stream.parameters, streamToken: "guessed-token" } });
    sim.sendConnected();
    sim.sendStart();
    assert.deepEqual(await sim.closed, { code: 1008, reason: "Stream not authorized" });
    const stored = await record(placed.call.callSid);
    assert.deepEqual([stored?.status, stored?.streamSid], ["ringing", null]);
  });

  it("a replayed handshake + start (token already used) → 1008, the finished call is not reopened", async () => {
    const placed = await placeCall();
    await (await openStream(placed)).run(audio.subarray(0, 1600));
    const replay = await openStream(placed); // the signature still matches: it has no timestamp
    replay.sendStart();
    assert.equal((await replay.closed).code, 1008);
    const stored = await record(placed.call.callSid);
    assert.deepEqual([stored?.status, stored?.mediaFrames], ["completed", 10]);
  });

  it("a start for another call ID burns the token: the real start afterwards is refused too", async () => {
    const placed = await placeCall();
    const tampered = await openStream(placed, { customParameters: { ...placed.stream.parameters, callId: "00000000-0000-0000-0000-000000000000" } });
    tampered.sendStart();
    assert.equal((await tampered.closed).code, 1008);
    const honest = await openStream(placed);
    honest.sendStart();
    assert.equal((await honest.closed).code, 1008);
  });

  it("another Twilio account or missing parameters → 1008", async () => {
    const placed = await placeCall();
    const other = await openStream(placed, { accountSid: `AC${"9".repeat(32)}` });
    other.sendStart();
    assert.equal((await other.closed).code, 1008);
    const bare = await openStream(placed, { customParameters: {} });
    bare.sendStart();
    assert.equal((await bare.closed).code, 1008);
    assert.equal((await record(placed.call.callSid))?.status, "ringing");
  });
});

describe("Media Streams: protocol rules", () => {
  it("five invalid messages (media before start, bad JSON, binary, wrong shape, a second connected) → 1008", async () => {
    const sim = await openStream(await placeCall());
    sim.sendMedia(Buffer.alloc(160, 0xff)); // before start
    sim.sendRaw("{not json");
    sim.sendRaw(Buffer.from([1, 2, 3])); // Twilio only sends text frames
    sim.sendRaw({ event: "media", streamSid: "MZ1" });
    sim.sendConnected(); // valid
    sim.sendConnected(); // a second connected
    assert.deepEqual(await sim.closed, { code: 1008, reason: "Too many invalid messages" });
  });

  it("an unknown (future) event is ignored and the call goes on", async () => {
    const placed = await placeCall();
    const sim = await openStream(placed);
    sim.sendRaw({ event: "some-future-event", sequenceNumber: "1", anything: true });
    const logs = await captureOutput(async () => {
      const { close } = await sim.run(audio.subarray(0, 800));
      assert.equal(close.code, 1000);
    });
    assert.equal(logs.includes("Invalid Media Stream message"), false);
  });

  it("the socket drops without a stop: the call's end is still recorded with the frames received", async () => {
    const live = await liveCalls();
    const placed = await placeCall();
    const sim = await openStream(placed);
    sim.sendConnected();
    sim.sendStart();
    await sim.playAudio(audio.subarray(0, 1600));
    await sim.close(); // like a dropped connection (no close frame)
    const ended = await callUpdate(live, placed.call.callSid, (call) => call["status"] === "completed");
    assert.equal((ended["stream"] as { mediaFrames: number }).mediaFrames, 10);
    await live.dispose();
  });

  it("DTMF digits reach the audio handler (never the logs)", async () => {
    const digits: string[] = [];
    let session: MediaStreamSession | undefined;
    let ended: (reason: string) => void = () => undefined;
    const done = new Promise<string>((resolve) => (ended = resolve));
    handlerFactory = (created) => {
      session = created;
      return { onDtmf: (digit) => digits.push(digit), onEnd: (reason) => ended(reason) };
    };
    try {
      const sim = await openStream(await placeCall());
      const logs = await captureOutput(async () => {
        sim.sendConnected();
        sim.sendStart();
        sim.sendDtmf("4");
        sim.sendDtmf("#");
        sim.sendStop();
        assert.equal(await done, "stop");
      });
      assert.deepEqual(digits, ["4", "#"]);
      assert.equal(session?.stats.dtmfDigits, 2);
      assert.equal(/"digit"/.test(logs), false);
    } finally {
      handlerFactory = undefined;
    }
  });

  it("the call's end is recorded only after the handler has finished (the last sentence is stored first)", async () => {
    let endStarted: () => void = () => undefined;
    const ending = new Promise<void>((resolve) => (endStarted = resolve));
    let finishEnd: () => void = () => undefined;
    handlerFactory = () => ({
      onEnd: () => {
        endStarted();
        return new Promise<void>((resolve) => (finishEnd = resolve));
      },
    });
    const live = await liveCalls();
    try {
      const placed = await placeCall();
      const sim = await openStream(placed);
      sim.sendConnected();
      sim.sendStart();
      await callUpdate(live, placed.call.callSid, (call) => call["status"] === "in-progress");
      sim.sendStop();
      await ending;
      assert.equal((await record(placed.call.callSid))?.status, "in-progress", "not ended while the handler is finishing");
      finishEnd();
      await callUpdate(live, placed.call.callSid, (call) => call["status"] === "completed");
    } finally {
      handlerFactory = undefined;
      await live.dispose();
    }
  });

  it("a handler that never finishes delays the call's end only up to the limit", async () => {
    const limited = await startServer({}, { media: { handlerEndTimeoutMs: 50 } });
    handlerFactory = () => ({ onEnd: () => new Promise<void>(() => undefined) });
    const live = await liveCalls(limited);
    try {
      const placed = await placeCall(limited);
      const sim = await openStream(placed, {}, limited);
      sim.sendConnected();
      sim.sendStart();
      const logs = await captureOutput(async () => {
        sim.sendStop();
        await callUpdate(live, placed.call.callSid, (call) => call["status"] === "completed");
      });
      assert.match(logs, /Media Stream handler still finishing/);
    } finally {
      handlerFactory = undefined;
      await live.dispose();
      await limited.close();
    }
  });

  it("an audio consumer that cannot start does not drop the call", async () => {
    handlerFactory = () => {
      throw new Error("provider misconfigured");
    };
    const live = await liveCalls();
    try {
      const placed = await placeCall();
      const sim = await openStream(placed);
      const logs = await captureOutput(async () => {
        sim.sendConnected();
        sim.sendStart();
        await sim.playAudio(audio.subarray(0, 1600));
        sim.sendStop();
        const ended = await callUpdate(live, placed.call.callSid, (call) => call["status"] === "completed");
        assert.equal((ended["stream"] as { mediaFrames: number }).mediaFrames, 10);
      });
      assert.match(logs, /Media Stream audio consumer could not start/);
    } finally {
      handlerFactory = undefined;
      await live.dispose();
    }
  });
});

describe("Media Streams: talking back to Twilio (bidirectional)", () => {
  it("audio + mark: Twilio echoes the mark once played; the handler hears about it", async () => {
    let played: (name: string) => void = () => undefined;
    const markPlayed = new Promise<string>((resolve) => (played = resolve));
    let session: MediaStreamSession | undefined;
    handlerFactory = (created) => {
      session = created;
      for (const frame of toFrames(audio.subarray(0, 480))) created.sendAudio(frame); // a 60 ms "greeting"
      created.sendMark("greeting-done");
      return { onMark: (name) => played(name) };
    };
    try {
      const sim = await openStream(await placeCall());
      sim.sendConnected();
      sim.sendStart();
      assert.equal(await markPlayed, "greeting-done");
      sim.sendStop();
      await sim.closed;
      assert.deepEqual([sim.inbox.audioFrames, sim.inbox.audioBytes, sim.echoedMarks], [3, 480, ["greeting-done"]]);
      assert.deepEqual([session?.stats.outboundFrames, session?.stats.marksSent, session?.stats.marksPlayed], [3, 1, 1]);
    } finally {
      handlerFactory = undefined;
    }
  });

  it("clear (the caller interrupted): Twilio stops playback and echoes the pending mark at once", async () => {
    let played: (name: string) => void = () => undefined;
    const markPlayed = new Promise<string>((resolve) => (played = resolve));
    handlerFactory = (created) => {
      for (const frame of toFrames(audio.subarray(0, 16_000))) created.sendAudio(frame); // 2 s of audio queued
      created.sendMark("long-answer");
      created.clear();
      return { onMark: (name) => played(name) };
    };
    try {
      // realtime: the simulator would only echo the mark after 2 s of playback, unless cleared.
      const sim = await openStream(await placeCall(), { realtime: true });
      const startedAt = Date.now();
      sim.sendConnected();
      sim.sendStart();
      assert.equal(await markPlayed, "long-answer");
      assert.ok(Date.now() - startedAt < 1500, "echoed on clear, not after playback");
      assert.equal(sim.inbox.clears, 1);
      sim.sendStop();
      await sim.closed;
    } finally {
      handlerFactory = undefined;
    }
  });
});

describe("Media Streams: shutdown and timeouts", () => {
  it("shutdown closes streams with 1001 and records each call's end before resolving", async () => {
    const own = await startServer();
    try {
      const live = await liveCalls(own);
      const placed = await placeCall(own);
      const sim = await openStream(placed, {}, own);
      sim.sendConnected();
      sim.sendStart();
      await callUpdate(live, placed.call.callSid, (call) => call["status"] === "in-progress"); // barrier: the stream is attached
      await sim.playAudio(audio.subarray(0, 800));
      await own.websockets.close(2000);
      assert.equal((await sim.closed).code, 1001);
      const stored = await own.deps.callRepository.findByCallSid(placed.call.callSid);
      assert.deepEqual([stored?.status, stored?.mediaFrames], ["completed", 5]);
    } finally {
      await own.close();
    }
  });

  it("no start within the start timeout → 1008 (real timing smoke)", async () => {
    const own = await startServer({}, { media: { startTimeoutMs: 150, idleTimeoutMs: 5000 } });
    try {
      const sim = await openStream(await placeCall(own), {}, own);
      sim.sendConnected();
      assert.deepEqual(await sim.closed, { code: 1008, reason: "No start message" });
    } finally {
      await own.close();
    }
  });

  it("a silent peer is terminated after the idle timeout and the call is ended (real timing smoke)", async () => {
    const own = await startServer({}, { media: { startTimeoutMs: 5000, idleTimeoutMs: 200 } });
    try {
      const live = await liveCalls(own);
      const placed = await placeCall(own);
      const sim = await openStream(placed, {}, own);
      sim.sendConnected();
      sim.sendStart();
      assert.equal((await sim.closed).code, 1006); // terminated: no close frame
      await callUpdate(live, placed.call.callSid, (call) => call["status"] === "completed");
    } finally {
      await own.close();
    }
  });
});

describe("calls.live is for staff and admins", () => {
  it("a doctor or patient may not subscribe", async () => {
    for (const roles of ["doctor", "patient"]) {
      const client = await server.connectAs(`${roles}-1`, roles);
      client.send({ type: "subscribe", id: "live", payload: { channel: "calls.live" } });
      const error = await client.next("error");
      assert.equal(error.payload.code, "FORBIDDEN");
      await client.dispose();
    }
  });
});

describe("Media Streams: the socket closes while start is still attaching", () => {
  it("the end is recorded after the attach finishes (once): the call is not left in progress", async () => {
    const { InMemoryCallRepository } = await import("../../src/modules/telephony/call.repository.js");
    const { InMemoryPatientRepository } = await import("../../src/modules/patients/patient.repository.js");
    let release: () => void = () => undefined;
    let entered: () => void = () => undefined;
    const attachEntered = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    /** The database is slow at the worst moment: consuming the stream token waits for the test. */
    class SlowAttachCalls extends InMemoryCallRepository {
      override async consumeStreamToken(callSid: string, tokenHash: string, now: string) {
        entered();
        await gate;
        return super.consumeStreamToken(callSid, tokenHash, now);
      }
    }
    const slow = await startServer({}, { overrides: { callRepository: new SlowAttachCalls(new InMemoryPatientRepository()) } });
    try {
      const placed = await placeCall(slow);
      const sim = await openStream(placed, {}, slow);
      sim.sendConnected();
      sim.sendStart();
      await attachEntered;
      await sim.close(); // the caller is gone before the server has accepted the stream
      release();

      const live = await liveCalls(slow);
      let call = await slow.deps.callRepository.findByCallSid(placed.call.callSid);
      while (call?.status !== "completed") {
        await callUpdate(live, placed.call.callSid, () => true);
        call = await slow.deps.callRepository.findByCallSid(placed.call.callSid);
      }
      assert.equal(call.streamSid, sim.streamSid, "the stream was attached, then ended");
      assert.notEqual(call.endedAt, null);
      assert.equal(call.mediaFrames, 0);
      live.socket.close();
    } finally {
      release();
      await slow.close();
    }
  });
});
