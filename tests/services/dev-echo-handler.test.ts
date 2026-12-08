import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { encodeMulaw, MULAW_FRAME_BYTES } from "../../src/modules/telephony/audio/mulaw.js";
import { createEchoHandler, DEFAULT_ECHO_OPTIONS } from "../../src/modules/telephony/media/dev-echo-handler.js";
import { MediaStreamSession, type MediaStreamHandler } from "../../src/modules/telephony/media/media-stream-session.js";

/** 20 ms of a loud 440 Hz tone (speech, for the energy detector) or of digital silence. */
function frame(loud: boolean): Buffer {
  const samples = new Int16Array(MULAW_FRAME_BYTES);
  if (loud) for (let i = 0; i < samples.length; i += 1) samples[i] = Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 8000));
  return encodeMulaw(samples);
}
const SPEECH = frame(true);
const SILENCE = frame(false);
const framesIn = (ms: number) => ms / 20;

/** A real session on a fake socket: what the echo sends is exactly what Twilio would receive. */
function setUp(): { handler: MediaStreamHandler; sent: { event: string; mark?: { name: string } }[]; feed: (audio: Buffer, ms: number) => void } {
  const sent: { event: string; mark?: { name: string } }[] = [];
  const session = new MediaStreamSession({
    callId: "call-1",
    callSid: `CA${"0".repeat(32)}`,
    streamSid: `MZ${"0".repeat(32)}`,
    socket: { bufferedAmount: 0, send: (text) => sent.push(JSON.parse(text) as { event: string }) },
    maxBufferedBytes: 256 * 1024,
  });
  const handler = createEchoHandler(session);
  const feed = (audio: Buffer, ms: number) => {
    for (let i = 0; i < framesIn(ms); i += 1) handler.onAudio?.(audio, 0);
  };
  return { handler, sent, feed };
}

const events = (sent: { event: string }[]) => sent.map((message) => message.event);
const count = (sent: { event: string }[], event: string) => sent.filter((message) => message.event === event).length;

describe("dev echo handler (DEV_MEDIA_ECHO)", () => {
  it("silence and noise below the threshold produce nothing", () => {
    const { sent, feed } = setUp();
    feed(SILENCE, 5000);
    assert.deepEqual(sent, []);
  });

  it("an utterance followed by 700 ms of quiet is played back (pre-roll + speech + the quiet), then a mark", () => {
    const { sent, feed } = setUp();
    feed(SILENCE, 1000);
    feed(SPEECH, 400);
    feed(SILENCE, 680);
    assert.deepEqual(sent, [], "not before 700 ms of quiet");
    feed(SILENCE, 20);
    const expectedFrames = framesIn(DEFAULT_ECHO_OPTIONS.preRollMs) + framesIn(400) + framesIn(700);
    assert.equal(count(sent, "media"), expectedFrames);
    assert.deepEqual(sent.at(-1), { event: "mark", streamSid: `MZ${"0".repeat(32)}`, mark: { name: "echo-1" } });
  });

  it("a click shorter than 60 ms does not start an utterance; one with under 200 ms of speech is not played", () => {
    const { sent, feed } = setUp();
    feed(SPEECH, 40);
    feed(SILENCE, 2000);
    feed(SPEECH, 100);
    feed(SILENCE, 2000);
    assert.deepEqual(sent, []);
    feed(SPEECH, 200);
    feed(SILENCE, 700);
    assert.equal(count(sent, "mark"), 1, "200 ms of speech is enough");
  });

  it("the caller speaking during playback clears it (barge-in); the new utterance is recorded and played next", () => {
    const { handler, sent, feed } = setUp();
    feed(SPEECH, 400);
    feed(SILENCE, 700);
    assert.equal(count(sent, "mark"), 1);
    sent.length = 0;
    feed(SPEECH, 60);
    assert.deepEqual(events(sent), ["clear"]);
    // Twilio echoes the cleared mark: it must not end the new recording.
    handler.onMark?.("echo-1");
    feed(SPEECH, 300);
    feed(SILENCE, 700);
    assert.equal(count(sent, "media") > 0, true);
    assert.equal(sent.at(-1)?.mark?.name, "echo-2");
  });

  it("after its mark comes back, it listens again (speech no longer clears)", () => {
    const { handler, sent, feed } = setUp();
    feed(SPEECH, 400);
    feed(SILENCE, 700);
    handler.onMark?.("echo-1");
    sent.length = 0;
    feed(SPEECH, 400);
    assert.equal(count(sent, "clear"), 0);
    feed(SILENCE, 700);
    assert.equal(sent.at(-1)?.mark?.name, "echo-2");
  });

  it("an utterance that never pauses is played back at 10 s", () => {
    const { sent, feed } = setUp();
    feed(SPEECH, 9_980);
    assert.equal(count(sent, "media"), 0);
    feed(SPEECH, 20);
    assert.equal(count(sent, "media"), framesIn(10_000));
    assert.equal(count(sent, "mark"), 1);
  });
});
