import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { describe, it } from "node:test";

import { loadConfig } from "../../src/config/index.js";
import { CALLS_LIVE_CHANNEL, createChannelAuthorizer } from "../../src/modules/realtime/channel-authorization.js";
import { createCallEventBroadcaster } from "../../src/modules/telephony/call-events.js";
import type { CallEntity } from "../../src/modules/telephony/call.repository.js";
import { MediaStreamSession, type MediaSocket } from "../../src/modules/telephony/media/media-stream-session.js";
import { twilioMediaEventSchema } from "../../src/modules/telephony/media/twilio-media.schemas.js";
import { createUpgradeDispatcher, type UpgradeHandler } from "../../src/upgrade-dispatcher.js";
import { PRODUCTION_ENV } from "../helpers/production-env.js";

const ACCOUNT = `AC${"a".repeat(32)}`;
const CALL = `CA${"b".repeat(32)}`;
const STREAM = `MZ${"c".repeat(32)}`;

/** The message examples from Twilio's "Media Streams - WebSocket Messages" page, with our fictional SIDs. */
const DOCUMENTED = {
  connected: { event: "connected", protocol: "Call", version: "1.0.0" },
  start: {
    event: "start",
    sequenceNumber: "1",
    start: {
      accountSid: ACCOUNT,
      streamSid: STREAM,
      callSid: CALL,
      tracks: ["inbound"],
      mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 },
      customParameters: { FirstName: "Jane", RemoteParty: "Bob" },
    },
    streamSid: STREAM,
  },
  media: {
    event: "media",
    sequenceNumber: "3",
    media: { track: "inbound", chunk: "1", timestamp: "5", payload: "no+JhoaJjpzSHxAKBgYJDhtEopGKh4aIjZm7JhQLBwYIDBUsr5iLh4aHi5O3LRYMCAYHCxIkxJ2OiYaHio+kSRsPCQYHCg8cRqSRioeGiI2ZvCcUCwcGCAwVLK+Yi4eGh4uTti0WDAgG" },
    streamSid: STREAM,
  },
  mark: { event: "mark", sequenceNumber: "4", streamSid: STREAM, mark: { name: "my label" } },
  dtmf: { event: "dtmf", streamSid: STREAM, sequenceNumber: "5", dtmf: { track: "inbound_track", digit: "1" } },
  stop: { event: "stop", sequenceNumber: "5", streamSid: STREAM, stop: { accountSid: ACCOUNT, callSid: CALL } },
} as const;

class FakeSocket implements MediaSocket {
  bufferedAmount = 0;
  readonly sent: unknown[] = [];
  send(text: string): void {
    this.sent.push(JSON.parse(text));
  }
}

describe("Twilio Media Streams message schemas", () => {
  it("accept every documented message shape", () => {
    for (const [name, message] of Object.entries(DOCUMENTED)) {
      const parsed = twilioMediaEventSchema.safeParse(message);
      assert.ok(parsed.success, `${name}: ${parsed.success ? "" : JSON.stringify(parsed.error.issues)}`);
    }
  });

  it("tolerate fields Twilio may add later (loose objects)", () => {
    assert.ok(twilioMediaEventSchema.safeParse({ ...DOCUMENTED.media, futureField: { a: 1 } }).success);
  });

  it("reject malformed messages", () => {
    const bad = [
      { ...DOCUMENTED.media, media: { ...DOCUMENTED.media.media, payload: "not base64 !!" } },
      { ...DOCUMENTED.media, media: { ...DOCUMENTED.media.media, payload: "A".repeat(8 * 1024 + 4) } },
      { ...DOCUMENTED.media, sequenceNumber: 3 },
      { ...DOCUMENTED.start, start: { ...DOCUMENTED.start.start, mediaFormat: { encoding: "audio/l16", sampleRate: 16000, channels: 1 } } },
      { ...DOCUMENTED.start, streamSid: "MZ-not-a-sid" },
      { ...DOCUMENTED.stop, stop: { accountSid: ACCOUNT, callSid: "CAshort" } },
      { ...DOCUMENTED.dtmf, dtmf: { track: "inbound_track", digit: "12" } },
    ];
    for (const message of bad) assert.equal(twilioMediaEventSchema.safeParse(message).success, false, JSON.stringify(message).slice(0, 80));
  });
});

describe("MediaStreamSession", () => {
  const newSession = (socket = new FakeSocket(), maxBufferedBytes = 1000) =>
    ({ socket, session: new MediaStreamSession({ callId: "call-1", callSid: CALL, streamSid: STREAM, socket, maxBufferedBytes }) });

  it("counts audio and sequence gaps (a late duplicate is not a gap)", () => {
    const { session } = newSession();
    for (const sequence of [1, 2, 3, 6, 5, 7]) session.recordSequence(sequence);
    session.recordAudio(160);
    session.recordAudio(160);
    assert.equal(session.stats.sequenceGaps, 2); // 4 and 5 missing when 6 arrived (5 came late)
    assert.equal(session.stats.mediaBytes, 320);
    assert.equal(session.audioSeconds, 0.04);
  });

  it("sends audio, marks and clear in Twilio's outbound shapes", () => {
    const { socket, session } = newSession();
    assert.equal(session.sendAudio(Buffer.from([0xff, 0x7f])), true);
    session.sendMark("greeting");
    session.clear();
    assert.deepEqual(socket.sent, [
      { event: "media", streamSid: STREAM, media: { payload: "/38=" } },
      { event: "mark", streamSid: STREAM, mark: { name: "greeting" } },
      { event: "clear", streamSid: STREAM },
    ]);
    assert.deepEqual(session.marksPending, ["greeting"]);
    assert.equal(session.recordMarkPlayed("greeting"), true);
    assert.equal(session.recordMarkPlayed("greeting"), false, "an echo we did not expect");
    assert.equal(session.stats.marksPlayed, 1);
  });

  it("backpressure: audio is skipped (counted) while the socket is backed up; marks are never skipped", () => {
    const { socket, session } = newSession(new FakeSocket(), 1000);
    socket.bufferedAmount = 1000;
    assert.equal(session.sendAudio(Buffer.alloc(160)), false);
    session.sendMark("after-skip");
    socket.bufferedAmount = 0;
    assert.equal(session.sendAudio(Buffer.alloc(160)), true);
    assert.deepEqual([session.stats.outboundFrames, session.stats.outboundDropped, socket.sent.length], [1, 1, 2]);
  });
});

describe("Upgrade dispatcher", () => {
  it("routes by exact path; everything else (and malformed URLs) goes to the fallback", () => {
    const seen: string[] = [];
    const handler = (name: string): UpgradeHandler => () => seen.push(name);
    const dispatch = createUpgradeDispatcher(new Map([["/ws/v1/twilio/media", handler("media")]]), handler("realtime"));
    const upgrade = (url: string) => dispatch({ url } as IncomingMessage, {} as Duplex, Buffer.alloc(0));
    upgrade("/ws/v1/twilio/media");
    upgrade("/ws/v1/twilio/media?x=1");
    upgrade("/ws/v1/twilio/media/");
    upgrade("/ws/v1/realtime");
    upgrade("http://[bad");
    assert.deepEqual(seen, ["media", "media", "realtime", "realtime", "realtime"]);
  });
});

describe("calls.live channel", () => {
  const user = (...roles: ("patient" | "doctor" | "staff" | "admin")[]) => ({ id: "u1", roles, method: "mock" as const });

  it("staff and admins only, in development AND production; other calls.* channels never", async () => {
    for (const config of [loadConfig({ NODE_ENV: "development" }), loadConfig(PRODUCTION_ENV)]) {
      const authorize = createChannelAuthorizer(config);
      assert.equal(await authorize(user("staff"), CALLS_LIVE_CHANNEL), true);
      assert.equal(await authorize(user("admin"), CALLS_LIVE_CHANNEL), true);
      assert.equal(await authorize(user("doctor"), CALLS_LIVE_CHANNEL), false);
      assert.equal(await authorize(user("patient"), CALLS_LIVE_CHANNEL), false);
      assert.equal(await authorize(user("staff"), "calls.anything"), false);
    }
  });

  it("broadcasts the masked call DTO only", () => {
    const sent: { channel: string; data: unknown }[] = [];
    const broadcast = createCallEventBroadcaster({ broadcast: (channel, data) => (sent.push({ channel, data }), 1) });
    const at = "2026-12-07T09:00:00.000Z";
    const call: CallEntity = {
      id: "0b8f0000-0000-0000-0000-000000000001",
      callSid: CALL,
      accountSid: ACCOUNT,
      direction: "inbound",
      fromNumber: "+15555550142",
      toNumber: "+15555550100",
      status: "ringing",
      patientId: null,
      callerMatch: "none",
      startedAt: at,
      answeredAt: null,
      endedAt: null,
      durationSeconds: null,
      streamSid: null,
      streamStartedAt: null,
      streamEndedAt: null,
      mediaFrames: 0,
      mediaBytes: 0,
      handoff: { reason: "emergency", at },
      createdAt: at,
      updatedAt: at,
      version: "0000000000000001",
    };
    broadcast(call);
    assert.equal(sent[0]?.channel, "calls.live");
    const text = JSON.stringify(sent[0]?.data);
    assert.match(text, /"event":"call.updated"/);
    assert.match(text, /"fromMasked":"\*\*\*0142"/);
    assert.match(text, /"handoff":\{"reason":"emergency","at":"2026-12-07T09:00:00.000Z"\}/);
    assert.equal(text.includes("5555550142"), false);
    assert.equal(text.includes("5555550100"), false);
  });
});
