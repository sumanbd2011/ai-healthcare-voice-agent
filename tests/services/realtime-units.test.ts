import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { AudioStreamTracker } from "../../src/modules/realtime/audio-stream-tracker.js";
import { MessageRouter } from "../../src/modules/realtime/message-router.js";
import { RealtimeConnection, type RealtimeSocket } from "../../src/modules/realtime/realtime-connection.js";
import { createDefaultMessageRouter } from "../../src/modules/realtime/realtime-handlers.js";
import { pingMessageSchema } from "../../src/modules/realtime/realtime.schemas.js";

describe("AudioStreamTracker", () => {
  it("perfectly paced in-order frames: 50 fps, zero jitter", () => {
    let now = 0;
    const tracker = new AudioStreamTracker({ now: () => now });
    for (let sequence = 0; sequence < 50; sequence += 1) {
      assert.equal(tracker.record(sequence, 160), sequence === 0 ? "first" : "in-order");
      now += 20;
    }
    const stats = tracker.stats;
    assert.equal(stats.framesReceived, 50);
    assert.equal(stats.bytesReceived, 8000);
    assert.equal(stats.framesPerSecond, 50);
    assert.equal(stats.jitterMs, 0);
    assert.equal(stats.missingFrames, 0);
  });

  it("uneven arrival raises jitter", () => {
    let now = 0;
    const tracker = new AudioStreamTracker({ now: () => now });
    for (let sequence = 0; sequence < 20; sequence += 1) {
      tracker.record(sequence, 160);
      now += sequence % 2 === 0 ? 5 : 35; // bursty network, same average rate
    }
    assert.ok(tracker.stats.jitterMs > 5, `jitter was ${tracker.stats.jitterMs}`);
  });

  it("classifies gaps, duplicates and late frames", () => {
    const tracker = new AudioStreamTracker({ now: () => 0 });
    const results = [0, 1, 5, 5, 2, 6].map((sequence) => tracker.record(sequence, 160));
    assert.deepEqual(results, ["first", "in-order", "gap", "duplicate", "late", "in-order"]);
    const stats = tracker.stats;
    assert.equal(stats.gaps, 1);
    assert.equal(stats.missingFrames, 2, "3 and 4 still missing after 2 arrived late");
    assert.equal(stats.duplicates, 1);
    assert.equal(stats.lateFrames, 1);
  });
});

/** A fake socket whose buffered amount the test controls (simulates a slow client). */
function fakeSocket() {
  const sent: string[] = [];
  const closes: { code?: number; reason?: string }[] = [];
  const socket: RealtimeSocket & { bufferedAmount: number; readyState: number } = {
    readyState: 1,
    bufferedAmount: 0,
    send: (data) => sent.push(data),
    close: (code, reason) => {
      closes.push({ code, reason });
      socket.readyState = 2;
    },
    terminate: () => undefined,
    ping: () => undefined,
  };
  return { socket, sent, closes };
}

function makeConnection(socket: RealtimeSocket, now = () => 0, maxMessages = 3) {
  return new RealtimeConnection({
    id: "c1",
    requestId: "r1",
    user: { id: "u1", roles: ["patient"], method: "mock" },
    socket,
    limits: { maxBufferedBytes: 1000, rateLimit: { maxMessages, windowMs: 1000 } },
    now,
  });
}

describe("RealtimeConnection backpressure", () => {
  it("sends normally while the buffer is below the limit", () => {
    const { socket, sent } = fakeSocket();
    const connection = makeConnection(socket);
    assert.equal(connection.send({ type: "echo", payload: { text: "hi" } }), true);
    assert.equal(sent.length, 1);
    assert.equal(connection.messagesSent, 1);
  });

  it("drops droppable messages for a slow client and keeps the connection", () => {
    const { socket, sent, closes } = fakeSocket();
    const connection = makeConnection(socket);
    socket.bufferedAmount = 5000;
    assert.equal(connection.sendText("{}", { droppable: true }), false);
    assert.equal(connection.messagesDropped, 1);
    assert.equal(sent.length, 0);
    assert.equal(closes.length, 0);
  });

  it("closes with 1013 when an essential message can't be queued", () => {
    const { socket, closes } = fakeSocket();
    const connection = makeConnection(socket);
    socket.bufferedAmount = 5000;
    assert.equal(connection.send({ type: "pong", payload: { serverTime: "" } }), false);
    assert.deepEqual(closes, [{ code: 1013, reason: "Client is not reading fast enough" }]);
    assert.equal(connection.send({ type: "pong", payload: { serverTime: "" } }), false, "nothing sent after close");
  });
});

describe("RealtimeConnection rate limit and violations", () => {
  it("allows maxMessages per window, notifies once, flags flooding, resets each window", () => {
    let now = 0;
    const { socket } = fakeSocket();
    const connection = makeConnection(socket, () => now, 3);
    const decisions = Array.from({ length: 7 }, () => connection.checkRateLimit());
    assert.deepEqual(decisions.slice(0, 3), [{ allowed: true }, { allowed: true }, { allowed: true }]);
    assert.deepEqual(decisions[3], { allowed: false, retryAfterMs: 1000, notify: true, abusive: false });
    assert.equal(decisions[4]?.allowed === false && decisions[4].notify, false, "only one notification per window");
    assert.equal(decisions[6]?.allowed === false && decisions[6].abusive, true, "> 2x the limit is abusive");
    assert.equal(connection.messagesRejected, 4);

    now = 1000;
    assert.deepEqual(connection.checkRateLimit(), { allowed: true });
  });

  it("reports when the protocol violation limit is reached", () => {
    const connection = makeConnection(fakeSocket().socket);
    const results = Array.from({ length: 5 }, () => connection.recordViolation());
    assert.deepEqual(results, [false, false, false, false, true]);
  });
});

describe("MessageRouter", () => {
  it("refuses two handlers for the same type", () => {
    const router = new MessageRouter().on(pingMessageSchema, () => undefined);
    assert.throws(() => router.on(pingMessageSchema, () => undefined), /Duplicate handler/);
  });

  it("resolves valid messages and reports every failure kind without throwing", () => {
    const router = createDefaultMessageRouter();
    const resolve = (text: string, isBinary = false) => router.resolve(Buffer.from(text), isBinary);

    const ok = resolve(JSON.stringify({ type: "ping" }));
    assert.equal(ok.ok, true);

    const cases: [string, boolean, string][] = [
      ["{", false, "INVALID_JSON"],
      ["[]", false, "VALIDATION_ERROR"],
      [JSON.stringify({ type: "nope" }), false, "BAD_REQUEST"],
      [JSON.stringify({ type: "ping", extra: true }), false, "VALIDATION_ERROR"],
      ["anything", true, "UNSUPPORTED_MEDIA_TYPE"],
    ];
    for (const [text, isBinary, code] of cases) {
      const result = resolve(text, isBinary);
      assert.equal(result.ok, false, text);
      assert.equal(!result.ok && result.error.code, code, text);
    }
  });
});
