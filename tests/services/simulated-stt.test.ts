import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { encodeMulaw, MULAW_FRAME_BYTES } from "../../src/modules/telephony/audio/mulaw.js";
import { createSimulatedSttProvider, DEFAULT_SIMULATED_SCRIPT } from "../../src/modules/speech/stt/simulated-stt.provider.js";
import type { SttEvent } from "../../src/modules/speech/stt/stt.types.js";

function frame(loud: boolean): Buffer {
  const samples = new Int16Array(MULAW_FRAME_BYTES);
  if (loud) for (let i = 0; i < samples.length; i += 1) samples[i] = Math.round(8000 * Math.sin((2 * Math.PI * 300 * i) / 8000));
  return encodeMulaw(samples);
}
const SPEECH = frame(true);
const QUIET = frame(false);

function setUp(script: readonly string[] = ["one two three four five"]) {
  const events: SttEvent[] = [];
  const stream = createSimulatedSttProvider({ script }).open({ callId: "call-1", language: "en" }, (event) => events.push(event));
  const feed = (audio: Buffer, ms: number) => {
    for (let i = 0; i < ms / 20; i += 1) stream.sendAudio(audio);
  };
  return { events, stream, feed };
}

const finals = (events: SttEvent[]) => events.filter((event) => event.type === "transcript" && event.isFinal);
const interims = (events: SttEvent[]) => events.filter((event) => event.type === "transcript" && !event.isFinal);

describe("simulated STT", () => {
  it("speech → speech-started, interim words as the caller speaks, then after 500 ms of quiet the final + utterance-end", () => {
    const { events, feed } = setUp();
    feed(QUIET, 1000);
    assert.deepEqual(events, []);
    feed(SPEECH, 1200);
    feed(QUIET, 480);
    assert.equal(finals(events).length, 0, "no final before 500 ms of quiet");
    feed(QUIET, 20);
    assert.deepEqual(events, [
      { type: "speech-started", segment: 1, atMs: 1000 },
      // voiced 300 ms → 1 word, 600 → 2, 900 → 3, 1200 → 4 (never the whole line before the final)
      { type: "transcript", segment: 1, isFinal: false, text: "one", startMs: 1000, endMs: 1300, confidence: 0.8 },
      { type: "transcript", segment: 1, isFinal: false, text: "one two", startMs: 1000, endMs: 1600, confidence: 0.8 },
      { type: "transcript", segment: 1, isFinal: false, text: "one two three", startMs: 1000, endMs: 1900, confidence: 0.8 },
      { type: "transcript", segment: 1, isFinal: false, text: "one two three four", startMs: 1000, endMs: 2200, confidence: 0.8 },
      { type: "transcript", segment: 1, isFinal: true, text: "one two three four five", startMs: 1000, endMs: 2200, confidence: 0.95 },
      { type: "utterance-end", segment: 1, atMs: 2700 },
    ]);
  });

  it("each utterance is the next line of the script (cycled); a short pause inside an utterance does not end it", () => {
    const { events, feed } = setUp(["first line", "second line"]);
    for (let i = 0; i < 3; i += 1) {
      feed(SPEECH, 400);
      feed(QUIET, 200); // a pause shorter than the endpointing
      feed(SPEECH, 400);
      feed(QUIET, 600);
    }
    assert.deepEqual(
      finals(events).map((event) => (event.type === "transcript" ? [event.segment, event.text] : [])),
      [
        [1, "first line"],
        [2, "second line"],
        [3, "first line"],
      ],
    );
    assert.equal(events.filter((event) => event.type === "utterance-end").length, 3);
  });

  it("a click shorter than 60 ms is not speech", () => {
    const { events, feed } = setUp();
    feed(SPEECH, 40);
    feed(QUIET, 2000);
    assert.deepEqual(events, []);
  });

  it("finish() delivers the final of an unfinished utterance; afterwards nothing more", async () => {
    const { events, feed, stream } = setUp();
    feed(SPEECH, 700);
    await stream.finish();
    assert.equal(finals(events).length, 1);
    assert.equal(events.at(-1)?.type, "utterance-end");
    const count = events.length;
    feed(SPEECH, 2000);
    feed(QUIET, 1000);
    assert.equal(events.length, count);
  });

  it("close() stops at once (no final for the unfinished utterance)", () => {
    const { events, feed, stream } = setUp();
    feed(SPEECH, 700);
    stream.close();
    feed(QUIET, 1000);
    assert.equal(finals(events).length, 0);
  });

  it("an utterance that never pauses is finalized at 15 s", () => {
    const { events, feed } = setUp();
    feed(SPEECH, 15_000);
    assert.equal(finals(events).length, 1);
    assert.ok(interims(events).length >= 4);
  });

  it("the default script is a fictional receptionist call; the provider declares English", () => {
    const provider = createSimulatedSttProvider();
    assert.deepEqual(provider.languages, ["en"]);
    assert.equal(provider.name, "simulated");
    assert.equal(DEFAULT_SIMULATED_SCRIPT.length, 5);
  });
});
