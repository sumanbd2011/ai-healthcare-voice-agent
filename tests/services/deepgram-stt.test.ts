import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, describe, it } from "node:test";

import { captureOutput } from "../helpers/capture-output.js";
import { startFakeDeepgram, type FakeDeepgram } from "../helpers/fake-deepgram.js";
import type { DeepgramConfig } from "../../src/interfaces/app-config.interface.js";
import { DeepgramResultAssembler } from "../../src/modules/speech/stt/deepgram/deepgram-assembler.js";
import { parseDeepgramMessage, type DeepgramMessage } from "../../src/modules/speech/stt/deepgram/deepgram-messages.js";
import {
  createDeepgramSttProvider,
  deepgramListenUrl,
  type DeepgramTimings,
} from "../../src/modules/speech/stt/deepgram/deepgram-stt.provider.js";
import type { SttEvent, SttStream } from "../../src/modules/speech/stt/stt.types.js";

/**
 * Deepgram adapter without a Deepgram account: the assembler is fed the fixtures in fixtures/deepgram
 * (built from the documented message shapes, not live recordings; Phase 9.3 records real ones), and
 * the connection layer talks to a local fake server. The connection tests use real sockets with
 * short timings and wait for conditions, never for fixed sleeps, except to prove that something
 * did NOT happen (no retry after a refused key).
 */

interface Fixture {
  source: string;
  messages: unknown[];
}

async function loadFixture(name: string): Promise<DeepgramMessage[]> {
  const fixture = JSON.parse(await readFile(new URL(`../../fixtures/deepgram/${name}`, import.meta.url), "utf8")) as Fixture;
  assert.ok(fixture.source.length > 0, "every fixture says where it comes from");
  return fixture.messages.map((message) => {
    const parsed = parseDeepgramMessage(JSON.stringify(message));
    assert.ok(parsed !== null, `fixture message parses: ${JSON.stringify(message).slice(0, 40)}`);
    return parsed;
  });
}

function assemble(messages: readonly DeepgramMessage[], offsetMs = 0): SttEvent[] {
  const events: SttEvent[] = [];
  const assembler = new DeepgramResultAssembler((event) => events.push(event));
  assembler.setConnectionOffset(offsetMs);
  for (const message of messages) assembler.handle(message);
  return events;
}

const results = (start: number, duration: number, transcript: string, flags: { is_final?: boolean; speech_final?: boolean }, words?: [number, number][]) => ({
  type: "Results",
  start,
  duration,
  ...flags,
  channel: {
    alternatives: [{ transcript, confidence: 0.9, ...(words === undefined ? {} : { words: words.map(([s, e]) => ({ word: "w", start: s, end: e, confidence: 0.9 })) }) }],
  },
});
const parse = (message: unknown): DeepgramMessage => {
  const parsed = parseDeepgramMessage(JSON.stringify(message));
  assert.ok(parsed !== null);
  return parsed;
};

describe("Deepgram messages → STT events (DeepgramResultAssembler, fixtures)", () => {
  it("is_final pieces are joined; speech_final ends the utterance (final + utterance-end); interims show the whole utterance so far", async () => {
    const events = assemble(await loadFixture("speech-final-two-pieces.json"));
    assert.deepEqual(events, [
      { type: "speech-started", segment: 1, atMs: 480 },
      { type: "transcript", segment: 1, isFinal: false, text: "hi i would like", startMs: 520, endMs: 900, confidence: 0.91 },
      { type: "transcript", segment: 1, isFinal: false, text: "Hi, I would like to book", startMs: 520, endMs: 1580, confidence: 0.93 },
      { type: "transcript", segment: 1, isFinal: false, text: "Hi, I would like to book an appointment", startMs: 520, endMs: 2200, confidence: 0.88 },
      { type: "transcript", segment: 1, isFinal: true, text: "Hi, I would like to book an appointment.", startMs: 520, endMs: 2240, confidence: 0.95 },
      { type: "utterance-end", segment: 1, atMs: 2700 },
    ]);
  });

  it("UtteranceEnd ends an utterance speech_final never closed; last_word_end -1 is ignored", async () => {
    const events = assemble(await loadFixture("utterance-end-fallback.json"));
    assert.deepEqual(events, [
      { type: "speech-started", segment: 1, atMs: 200 },
      { type: "transcript", segment: 1, isFinal: false, text: "My name is Alex Example.", startMs: 240, endMs: 1360, confidence: 0.9 },
      { type: "transcript", segment: 1, isFinal: true, text: "My name is Alex Example.", startMs: 240, endMs: 1360, confidence: 0.9 },
      { type: "utterance-end", segment: 1, atMs: 1360 },
    ]);
  });

  it("a late UtteranceEnd for an utterance speech_final already ended does not end the next one", () => {
    const events = assemble([
      parse(results(0, 1.2, "Hello.", { is_final: true, speech_final: true }, [[0.2, 0.9]])),
      parse({ type: "SpeechStarted", channel: [0], timestamp: 1.5 }),
      parse(results(1.2, 0.8, "I need", { is_final: false }, [[1.6, 1.9]])),
      parse({ type: "UtteranceEnd", channel: [0, 1], last_word_end: 0.9 }), // belongs to "Hello."
    ]);
    assert.deepEqual(
      events.map((event) => event.type),
      ["speech-started", "transcript", "utterance-end", "speech-started", "transcript"],
    );
    assert.equal(events.filter((event) => event.type === "utterance-end").length, 1);
  });

  it("after a reconnect: times are offset, replayed audio's results are dropped, the utterance continues", () => {
    const events: SttEvent[] = [];
    const assembler = new DeepgramResultAssembler((event) => events.push(event));
    assembler.handle(parse(results(0, 0.6, "first part", { is_final: true }, [[0.1, 0.5]])));
    assert.equal(assembler.confirmedMs, 600);
    // Connection 2 starts at audio position 600 ms; its times restart at 0.
    assembler.setConnectionOffset(600);
    assembler.handle(parse(results(0, 0, "", { is_final: true })));
    assembler.handle(parse(results(0, 0.4, "second part", { is_final: true, speech_final: true }, [[0.05, 0.3]])));
    assert.deepEqual(
      events.filter((event) => event.type !== "transcript" || event.isFinal),
      [
        { type: "speech-started", segment: 1, atMs: 100 },
        { type: "transcript", segment: 1, isFinal: true, text: "first part second part", startMs: 100, endMs: 900, confidence: 0.9 },
        { type: "utterance-end", segment: 1, atMs: 1000 },
      ],
    );

    // A piece ending at or before what is committed is a replay duplicate: no event at all.
    const before = events.length;
    assembler.setConnectionOffset(0);
    assembler.handle(parse(results(0, 0.6, "first part", { is_final: true }, [[0.1, 0.5]])));
    assembler.handle(parse(results(0.2, 0.4, "first", { is_final: false }, [[0.2, 0.5]])));
    assert.equal(events.length, before);
  });

  it("flush ends the open utterance with the settled text only; speech without words ends with utterance-end alone", () => {
    const events = assemble([
      parse({ type: "SpeechStarted", timestamp: 0.1 }),
      parse(results(0, 1, "settled", { is_final: true }, [[0.1, 0.8]])),
      parse(results(1, 0.5, "a guess", { is_final: false }, [[1.1, 1.4]])),
    ]);
    const assembler = new DeepgramResultAssembler((event) => events.push(event));
    assembler.handle(parse({ type: "SpeechStarted", timestamp: 0.2 }));
    assembler.flush(900);
    assert.deepEqual(events.at(-1), { type: "utterance-end", segment: 1, atMs: 900 });
    assert.ok(!events.some((event) => event.type === "transcript" && event.isFinal && event.text.includes("guess")));

    const flushed: SttEvent[] = [];
    const withText = new DeepgramResultAssembler((event) => flushed.push(event));
    withText.handle(parse(results(0, 1, "settled", { is_final: true }, [[0.1, 0.8]])));
    withText.handle(parse(results(1, 0.5, "a guess", { is_final: false }, [[1.1, 1.4]])));
    withText.flush(1500);
    assert.deepEqual(flushed.slice(-2), [
      { type: "transcript", segment: 1, isFinal: true, text: "settled", startMs: 100, endMs: 800, confidence: 0.9 },
      { type: "utterance-end", segment: 1, atMs: 1500 },
    ]);
  });

  it("unknown types, bad JSON and malformed known types are ignored (null)", () => {
    assert.equal(parseDeepgramMessage("not json"), null);
    assert.equal(parseDeepgramMessage(JSON.stringify({ type: "SomethingNew", value: 1 })), null);
    assert.equal(parseDeepgramMessage(JSON.stringify({ type: "Results", start: "zero" })), null);
    assert.equal(parseDeepgramMessage(JSON.stringify({ type: "Error", variant: "x", description: "y" }))?.type, "Error");
  });
});

const API_KEY = "fake-deepgram-key-0123456789abcdef";
const FAST: Partial<DeepgramTimings> = {
  keepAliveMs: 40,
  pingIntervalMs: 10,
  // Generous: an event-loop stall under parallel load must not look like a silent drop (only the
  // watchdog test shortens it).
  watchdogMs: 1000,
  backoffMs: [10, 20],
  pumpIntervalMs: 5,
  replaySpeed: 100,
  handshakeTimeoutMs: 1000,
  finishTimeoutMs: 1000,
};

function deepgramConfig(listenUrl: string): DeepgramConfig {
  return { apiKey: API_KEY, model: "nova-3", listenUrl, endpointingMs: 300, utteranceEndMs: 1000 };
}

/** Audio frame n (20 ms, 160 bytes) filled with its own number, so replays can be checked byte for byte. */
const frame = (n: number) => Buffer.alloc(160, n % 256);
const frames = (from: number, to: number) => Buffer.concat(Array.from({ length: to - from }, (_, i) => frame(from + i)));

async function eventually(condition: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) assert.fail(`timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function openStream(server: FakeDeepgram, timings: Partial<DeepgramTimings> = FAST) {
  const events: SttEvent[] = [];
  const stream: SttStream = createDeepgramSttProvider(deepgramConfig(server.url), { timings }).open({ callId: "call-dg", language: "en" }, (event) =>
    events.push(event),
  );
  return { stream, events };
}

describe("Deepgram connection (fake server, real sockets, short timings)", () => {
  let server: FakeDeepgram;
  before(async () => {
    server = await startFakeDeepgram();
  });
  after(async () => {
    await server.close();
  });

  it("the listen URL carries the documented parameters; the key goes only in the Authorization header", () => {
    const url = new URL(deepgramListenUrl(deepgramConfig("wss://api.deepgram.com/v1/listen"), "en"));
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      encoding: "mulaw",
      sample_rate: "8000",
      channels: "1",
      model: "nova-3",
      language: "en",
      interim_results: "true",
      endpointing: "300",
      utterance_end_ms: "1000",
      vad_events: "true",
      smart_format: "true",
      punctuate: "true",
    });
    assert.ok(!url.toString().includes(API_KEY));
  });

  it("streams audio as binary frames, delivers results as events, and finish() sends CloseStream and waits for the last results", async () => {
    const own = await startFakeDeepgram();
    try {
      const { stream, events } = openStream(own);
      for (let n = 0; n < 3; n += 1) stream.sendAudio(frame(n)); // before the connection is open: buffered
      const connection = await own.connection(1);
      assert.equal(connection.authorization, `Token ${API_KEY}`);
      assert.equal(connection.query.get("encoding"), "mulaw");
      assert.equal(connection.query.get("sample_rate"), "8000");
      for (let n = 3; n < 10; n += 1) stream.sendAudio(frame(n));
      await eventually(() => connection.audio().length === 1600, "10 frames received");
      assert.deepEqual(connection.audio(), frames(0, 10));

      connection.send({ type: "SpeechStarted", timestamp: 0.04 });
      connection.send(results(0, 0.2, "hello there", { is_final: true }, [[0.04, 0.18]]));
      await eventually(() => events.length === 2, "speech-started + interim");

      // finish(): CloseStream; the fake closes after it, like Deepgram after its last results.
      await stream.finish();
      assert.deepEqual(connection.controls.at(-1), { type: "CloseStream" });
      assert.deepEqual(events.slice(-2), [
        { type: "transcript", segment: 1, isFinal: true, text: "hello there", startMs: 40, endMs: 180, confidence: 0.9 },
        { type: "utterance-end", segment: 1, atMs: 200 },
      ]);
      assert.equal(await connection.closed, 1000);
      stream.sendAudio(frame(99)); // after finish: ignored, no throw
    } finally {
      await own.close();
    }
  });

  it("sends KeepAlive while no audio flows (Deepgram closes idle streams after ~12 s)", async () => {
    const { stream } = openStream(server);
    const connection = await server.connection(server.connections.length + 1);
    await eventually(() => connection.controls.some((control) => control.type === "KeepAlive"), "a KeepAlive");
    stream.close();
  });

  it("reconnects after a drop and replays the unconfirmed audio: offset times, duplicates dropped, one outage error", async () => {
    const own = await startFakeDeepgram();
    try {
      const { stream, events } = openStream(own);
      const first = await own.connection(1);
      for (let n = 0; n < 50; n += 1) stream.sendAudio(frame(n)); // 1000 ms
      await eventually(() => first.audio().length === 50 * 160, "1 s of audio on connection 1");
      first.send({ type: "SpeechStarted", timestamp: 0.1 });
      first.send(results(0, 0.6, "first part", { is_final: true }, [[0.1, 0.5]]));
      await eventually(() => events.some((event) => event.type === "transcript"), "the settled first piece");

      first.socket.terminate(); // a network drop
      const second = await own.connection(2);
      for (let n = 50; n < 55; n += 1) stream.sendAudio(frame(n)); // live audio during the replay
      // Replay starts at the confirmed position (600 ms = frame 30), live audio follows, in order.
      await eventually(() => second.audio().length === 25 * 160, "replay + live audio on connection 2");
      assert.deepEqual(second.audio(), frames(30, 55));
      assert.equal(second.authorization, `Token ${API_KEY}`);

      second.send(results(0, 0, "", { is_final: true })); // nothing new
      second.send(results(0, 0.4, "second part", { is_final: true, speech_final: true }, [[0.05, 0.3]]));
      await eventually(() => events.some((event) => event.type === "utterance-end"), "utterance end");
      assert.deepEqual(
        events.filter((event) => event.type !== "transcript" || event.isFinal),
        [
          { type: "speech-started", segment: 1, atMs: 100 },
          { type: "error", code: "provider-unavailable", retryable: true },
          { type: "transcript", segment: 1, isFinal: true, text: "first part second part", startMs: 100, endMs: 900, confidence: 0.9 },
          { type: "utterance-end", segment: 1, atMs: 1000 },
        ],
      );
      stream.close();
    } finally {
      await own.close();
    }
  });

  it("replays at no more than replaySpeed × real time", async () => {
    const own = await startFakeDeepgram();
    try {
      own.refuseWith(503); // first attempt fails: everything is replayed by the second
      const { stream } = openStream(own, { ...FAST, replaySpeed: 10, backoffMs: [30, 30] });
      for (let n = 0; n < 50; n += 1) stream.sendAudio(frame(n)); // 1000 ms of audio
      await eventually(() => own.handshakes >= 1, "first handshake");
      own.refuseWith(null);
      const connection = await own.connection(1);
      const started = performance.now();
      await eventually(() => connection.audio().length === 50 * 160, "the whole replay");
      // 1000 ms at 10× ≥ ~100 ms (lower bound only: a slow machine may take longer, never less).
      assert.ok(performance.now() - started >= 80, `replay took ${Math.round(performance.now() - started)} ms`);
      assert.deepEqual(connection.audio(), frames(0, 50));
      stream.close();
    } finally {
      await own.close();
    }
  });

  it("a refused key (401) stops transcription for the call: provider-rejected, not retried", async () => {
    const own = await startFakeDeepgram();
    try {
      own.refuseWith(401);
      const output = await captureOutput(async () => {
        const { events } = openStream(own);
        await eventually(() => events.length === 1, "the rejection");
        assert.deepEqual(events, [{ type: "error", code: "provider-rejected", retryable: false }]);
        await new Promise((resolve) => setTimeout(resolve, 100)); // > every backoff: proves no retry
        assert.equal(own.handshakes, 1);
      });
      assert.ok(!output.includes(API_KEY), "the API key never reaches the logs");
    } finally {
      await own.close();
    }
  });

  it("gives up after the last backoff (provider-unavailable, retryable once, then final)", async () => {
    const own = await startFakeDeepgram();
    try {
      own.refuseWith(503);
      const { events } = openStream(own);
      await eventually(() => events.length === 2, "two errors");
      assert.deepEqual(events, [
        { type: "error", code: "provider-unavailable", retryable: true },
        { type: "error", code: "provider-unavailable", retryable: false },
      ]);
      assert.equal(own.handshakes, 3); // first try + 2 backoffs
    } finally {
      await own.close();
    }
  });

  it("a server that accepts and then closes at once is not retried for ever: the backoff restarts only after a healthy connection", async () => {
    const own = await startFakeDeepgram();
    let accepted = 0;
    const closeEach = async () => {
      for (;;) {
        const connection = await own.connection(accepted + 1);
        accepted += 1;
        connection.socket.close(1011);
      }
    };
    void closeEach();
    try {
      const { stream, events } = openStream(own, { ...FAST, backoffMs: [10, 10] });
      stream.sendAudio(frame(1));
      await eventually(() => events.length === 2, "two errors");
      assert.deepEqual(events, [
        { type: "error", code: "provider-unavailable", retryable: true },
        { type: "error", code: "provider-unavailable", retryable: false },
      ]);
      await new Promise((resolve) => setTimeout(resolve, 100)); // > every backoff: proves it stopped
      assert.equal(own.handshakes, 3); // first try + 2 backoffs
    } finally {
      await own.close();
    }
  });

  it("a healthy connection (a message from Deepgram, or open for stableMs) restarts the backoff: each later drop is one outage error", async () => {
    const own = await startFakeDeepgram();
    try {
      // One reconnect allowed per outage: without the restart, the second drop would end transcription.
      const { stream, events } = openStream(own, { ...FAST, backoffMs: [10], stableMs: 50 });
      const first = await own.connection(1);
      first.send({ type: "SpeechStarted", timestamp: 0 }); // healthy: Deepgram answered
      await eventually(() => events.some((event) => event.type === "speech-started"), "a message on connection 1");
      first.socket.terminate();
      const second = await own.connection(2);
      await new Promise((resolve) => setTimeout(resolve, 120)); // healthy: open longer than stableMs
      second.socket.terminate();
      await own.connection(3);
      assert.deepEqual(
        events.filter((event) => event.type === "error"),
        [
          { type: "error", code: "provider-unavailable", retryable: true },
          { type: "error", code: "provider-unavailable", retryable: true },
        ],
      );
      stream.close();
    } finally {
      await own.close();
    }
  });

  it("close() during finish() ends the wait at once (no timer keeps the process alive)", async () => {
    const own = await startFakeDeepgram();
    try {
      own.refuseWith(null);
      const { stream } = openStream(own, { ...FAST, finishTimeoutMs: 60_000 });
      const connection = await own.connection(1);
      connection.socket.removeAllListeners("message"); // this server never answers CloseStream
      await eventually(() => connection.socket.readyState === connection.socket.OPEN, "open");
      const finished = stream.finish();
      stream.close();
      const started = Date.now();
      await finished;
      assert.ok(Date.now() - started < 1000);
    } finally {
      await own.close();
    }
  });

  it("a silent connection (no pong, no message) is dropped by the watchdog and replaced", async () => {
    const silent = await startFakeDeepgram({ autoPong: false });
    try {
      const { stream } = openStream(silent, { ...FAST, keepAliveMs: 10_000, watchdogMs: 150 });
      await silent.connection(1);
      await silent.connection(2);
      stream.close();
    } finally {
      await silent.close();
    }
  });

  it("an outage longer than the buffer drops the oldest audio and says so once (audio-dropped)", async () => {
    const own = await startFakeDeepgram();
    try {
      own.refuseWith(503);
      const { stream, events } = openStream(own, { ...FAST, maxBufferMs: 200, backoffMs: [5000] });
      for (let n = 0; n < 30; n += 1) stream.sendAudio(frame(n));
      assert.deepEqual(
        events.filter((event) => event.type === "error" && event.code === "audio-dropped"),
        [{ type: "error", code: "audio-dropped", retryable: true }],
      );
      stream.close();
    } finally {
      await own.close();
    }
  });
});
