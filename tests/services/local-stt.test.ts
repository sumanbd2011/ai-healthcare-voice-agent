import assert from "node:assert/strict";
import { createServer } from "node:net";
import { after, before, describe, it } from "node:test";

import { startFakeWhisper, whisperAnswer, type FakeWhisper } from "../helpers/fake-whisper.js";
import { encodeMulaw, MULAW_FRAME_BYTES } from "../../src/modules/telephony/audio/mulaw.js";
import { upsample2x } from "../../src/modules/telephony/audio/resample.js";
import { buildPcm16Wav, parseWav } from "../../src/modules/telephony/audio/wav.js";
import { createLocalSttProvider, toWhisperWav } from "../../src/modules/speech/stt/local/local-stt.provider.js";
import { UtteranceDetector, type UtteranceEnded, type UtteranceEvent } from "../../src/modules/speech/stt/local/utterance-detector.js";
import {
  cleanWhisperText,
  createLocalSttHealthCheck,
  createWhisperClient,
  WhisperRequestError,
  type WhisperClient,
  type WhisperTranscription,
} from "../../src/modules/speech/stt/local/whisper-client.js";
import type { SttEvent } from "../../src/modules/speech/stt/stt.types.js";

function frame(loud: boolean): Buffer {
  const samples = new Int16Array(MULAW_FRAME_BYTES);
  if (loud) for (let i = 0; i < samples.length; i += 1) samples[i] = Math.round(8000 * Math.sin((2 * Math.PI * 300 * i) / 8000));
  return encodeMulaw(samples);
}
const SPEECH = frame(true);
const QUIET = frame(false);
/** μ-law bytes per ms at 8 kHz. */
const BYTES_PER_MS = 8;

const DETECTOR = { speechThreshold: 500, speechStartMs: 60, endpointingMs: 500, maxUtteranceMs: 10_000, preRollMs: 300, tailMs: 200 };
const CONFIG = { url: "http://127.0.0.1:9/inference", timeoutMs: 15_000, endpointingMs: 500, maxUtteranceMs: 10_000 };

/** A closed port: connecting to it is refused at once. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("audio for Whisper: 8 kHz μ-law → 16 kHz PCM WAV", () => {
  it("upsample2x keeps every original sample, doubles the length and keeps a constant signal constant", () => {
    const input = Int16Array.from([100, -200, 300, 400, -500]);
    const output = upsample2x(input);
    assert.equal(output.length, 10);
    for (let i = 0; i < input.length; i += 1) assert.equal(output[2 * i], input[i]);
    assert.ok(upsample2x(new Int16Array(50).fill(1234)).every((sample) => sample === 1234));
  });

  it("a 1 kHz tone at 8 kHz becomes the same tone at 16 kHz (interpolated samples within 2 % of the true value)", () => {
    const tone = (rate: number, n: number) => Int16Array.from({ length: n }, (_, i) => Math.round(10_000 * Math.sin((2 * Math.PI * 1000 * i) / rate)));
    const output = upsample2x(tone(8000, 400));
    const truth = tone(16_000, 800);
    // Away from the edges (where the filter sees repeated samples).
    for (let i = 40; i < 760; i += 1) assert.ok(Math.abs((output[i] ?? 0) - (truth[i] ?? 0)) <= 200, `sample ${String(i)}`);
  });

  it("buildPcm16Wav writes a WAV that parseWav reads back; toWhisperWav turns one 20 ms frame into 320 samples at 16 kHz", () => {
    const samples = Int16Array.from([0, 1, -1, 32767, -32768]);
    const parsed = parseWav(buildPcm16Wav(samples, 16_000));
    assert.equal(parsed.format, "pcm16");
    assert.equal(parsed.sampleRate, 16_000);
    assert.equal(parsed.channels, 1);
    assert.deepEqual([...new Int16Array(parsed.data.buffer.slice(parsed.data.byteOffset, parsed.data.byteOffset + parsed.data.length))], [...samples]);
    const wav = parseWav(toWhisperWav(SPEECH));
    assert.equal(wav.sampleRate, 16_000);
    assert.equal(wav.data.length, 320 * 2);
  });
});

describe("UtteranceDetector (energy VAD in audio time)", () => {
  const feed = (detector: UtteranceDetector, audio: Buffer, ms: number): UtteranceEvent[] => {
    const events: UtteranceEvent[] = [];
    for (let i = 0; i < ms / 20; i += 1) events.push(...detector.push(audio));
    return events;
  };

  it("60 ms of speech starts an utterance; 500 ms of quiet ends it with 300 ms pre-roll, the speech and a 200 ms tail", () => {
    const detector = new UtteranceDetector(DETECTOR);
    assert.deepEqual(feed(detector, QUIET, 1000), []);
    assert.deepEqual(feed(detector, SPEECH, 1200), [{ type: "started", segment: 1, atMs: 1000 }]);
    assert.deepEqual(feed(detector, QUIET, 480), []);
    const [ended] = feed(detector, QUIET, 20) as UtteranceEnded[];
    assert.ok(ended !== undefined);
    assert.deepEqual({ ...ended, audio: ended.audio.length }, {
      type: "ended",
      segment: 1,
      startMs: 1000,
      speechEndMs: 2200,
      atMs: 2700,
      reason: "quiet",
      audio: (300 + 1200 + 200) * BYTES_PER_MS,
    });
    assert.deepEqual(ended.audio.subarray(0, 300 * BYTES_PER_MS), Buffer.concat(Array.from({ length: 15 }, () => QUIET)));
  });

  it("short pauses inside an utterance do not end it; a lone loud frame does not start one", () => {
    const detector = new UtteranceDetector(DETECTOR);
    const events = [...feed(detector, SPEECH, 40), ...feed(detector, QUIET, 200), ...feed(detector, SPEECH, 400), ...feed(detector, QUIET, 300), ...feed(detector, SPEECH, 400)];
    assert.deepEqual(events, [{ type: "started", segment: 1, atMs: 240 }]);
  });

  it("speech longer than maxUtteranceMs is cut into pieces that fit the model's window, without repeating audio", () => {
    const detector = new UtteranceDetector({ ...DETECTOR, maxUtteranceMs: 1000 });
    const events = [...feed(detector, SPEECH, 2500), ...feed(detector, QUIET, 500)];
    const ended = events.filter((event): event is UtteranceEnded => event.type === "ended");
    assert.deepEqual(
      ended.map(({ segment, startMs, reason, audio }) => ({ segment, startMs, reason, ms: audio.length / BYTES_PER_MS })),
      [
        { segment: 1, startMs: 0, reason: "max-length", ms: 1000 },
        { segment: 2, startMs: 1000, reason: "max-length", ms: 1000 },
        { segment: 3, startMs: 2000, reason: "quiet", ms: 700 },
      ],
    );
    // Every frame of speech is in exactly one clip (the last one adds its 200 ms tail).
    assert.equal(ended.reduce((sum, event) => sum + event.audio.length, 0), (2500 + 200) * BYTES_PER_MS);
  });

  it("flush() ends the utterance in progress (reason finish); with none in progress it gives nothing", () => {
    const detector = new UtteranceDetector(DETECTOR);
    assert.deepEqual(detector.flush(), []);
    feed(detector, SPEECH, 600);
    const [ended] = detector.flush() as UtteranceEnded[];
    assert.equal(ended?.reason, "finish");
    assert.equal(ended.audio.length, 600 * BYTES_PER_MS);
    assert.deepEqual(detector.flush(), []);
  });
});

describe("whisper-server client (fake server over real HTTP)", () => {
  let whisper: FakeWhisper;
  before(async () => {
    whisper = await startFakeWhisper();
  });
  after(() => whisper.close());

  it("posts the WAV as multipart with verbose_json + temperature 0; reads the text and the mean word probability", async () => {
    const client = createWhisperClient({ url: whisper.url, timeoutMs: 5000 });
    const wav = toWhisperWav(Buffer.concat([SPEECH, SPEECH]));
    whisper.reply({
      status: 200,
      body: JSON.stringify({
        text: " Hello,\n there. [BLANK_AUDIO]\n",
        segments: [
          { text: " Hello,", words: [{ word: " Hello", probability: 0.8 }, { word: ",", probability: 0.1 }] },
          { text: " there.", words: [{ word: " there", probability: 0.9 }, { word: ".", probability: 0.2 }] },
        ],
      }),
    });
    const result = await client.transcribe(wav, new AbortController().signal);
    // Punctuation-only "words" do not count towards the confidence.
    assert.deepEqual(result, { text: "Hello, there.", confidence: 0.85 });
    const request = whisper.requests.at(-1);
    assert.equal(request?.path, "/inference");
    assert.ok(request.contentType.startsWith("multipart/form-data; boundary="));
    assert.deepEqual(request.fields, { response_format: "verbose_json", temperature: "0" });
    assert.deepEqual(request.file, wav);
  });

  it("plain {text} without words → confidence null; non-speech markers are removed", async () => {
    const client = createWhisperClient({ url: whisper.url, timeoutMs: 5000 });
    whisper.reply({ status: 200, body: '{"text":" [BLANK_AUDIO]\\n"}' }, { status: 200, body: '{"text":" (coughs) Yes. *music*"}' });
    assert.deepEqual(await client.transcribe(toWhisperWav(SPEECH), new AbortController().signal), { text: "", confidence: null });
    assert.deepEqual(await client.transcribe(toWhisperWav(SPEECH), new AbortController().signal), { text: "Yes.", confidence: null });
    assert.equal(cleanWhisperText("  one\n two  "), "one two");
  });

  it("errors: 4xx → rejected, 5xx / unreadable body / refused / slow → unavailable, with a code and never the server's text", async () => {
    const client = createWhisperClient({ url: whisper.url, timeoutMs: 5000 });
    const failure = async (promise: Promise<WhisperTranscription>) => {
      const error = await promise.then(
        () => assert.fail("expected a failure"),
        (caught: unknown) => caught,
      );
      assert.ok(error instanceof WhisperRequestError);
      return { kind: error.kind, reason: error.reason };
    };
    const signal = new AbortController().signal;
    whisper.reply({ status: 400, body: "Invalid request" }, { status: 503, body: "busy" }, { status: 200, body: "<html>" }, { status: 200, body: '{"words":[]}' });
    assert.deepEqual(await failure(client.transcribe(toWhisperWav(SPEECH), signal)), { kind: "rejected", reason: "HTTP_400" });
    assert.deepEqual(await failure(client.transcribe(toWhisperWav(SPEECH), signal)), { kind: "unavailable", reason: "HTTP_503" });
    assert.deepEqual(await failure(client.transcribe(toWhisperWav(SPEECH), signal)), { kind: "unavailable", reason: "BAD_RESPONSE" });
    assert.deepEqual(await failure(client.transcribe(toWhisperWav(SPEECH), signal)), { kind: "unavailable", reason: "BAD_RESPONSE" });

    const refused = createWhisperClient({ url: `http://127.0.0.1:${String(await closedPort())}/inference`, timeoutMs: 5000 });
    assert.deepEqual(await failure(refused.transcribe(toWhisperWav(SPEECH), signal)), { kind: "unavailable", reason: "CONNECTION" });

    // (real timing smoke) a server that never answers: the request gives up after timeoutMs.
    whisper.reply({ hang: true });
    const slow = createWhisperClient({ url: whisper.url, timeoutMs: 100 });
    assert.deepEqual(await failure(slow.transcribe(toWhisperWav(SPEECH), signal)), { kind: "unavailable", reason: "TIMEOUT" });
  });

  it("the caller's abort (the call ended) is not reported as a server failure", async () => {
    const client = createWhisperClient({ url: whisper.url, timeoutMs: 5000 });
    whisper.reply({ hang: true });
    const controller = new AbortController();
    const pending = client.transcribe(toWhisperWav(SPEECH), controller.signal);
    controller.abort();
    await assert.rejects(pending, (error: unknown) => !(error instanceof WhisperRequestError));
  });

  it("the readiness check asks GET /health next to /inference: 200 → up, other status / refused → a short reason", async () => {
    const check = createLocalSttHealthCheck(whisper.url);
    assert.equal(check.name, "speech-to-text");
    await check.check();
    whisper.setHealth(503);
    const down = await check.check().then(
      () => assert.fail("expected down"),
      (error: unknown) => check.describeFailure?.(error),
    );
    assert.equal(down, "HTTP_503");
    whisper.setHealth(200);
    const refused = createLocalSttHealthCheck(`http://127.0.0.1:${String(await closedPort())}/inference`);
    const reason = await refused.check().then(
      () => assert.fail("expected refused"),
      (error: unknown) => refused.describeFailure?.(error),
    );
    assert.equal(reason, "CONNECTION_REFUSED");
  });
});

/** A client whose answers the test gives by hand, one request at a time. */
function manualClient() {
  const pending: { wav: Buffer; signal: AbortSignal; resolve: (result: WhisperTranscription) => void; reject: (error: unknown) => void }[] = [];
  const client: WhisperClient = {
    transcribe: (wav, signal) => new Promise((resolve, reject) => pending.push({ wav, signal, resolve, reject })),
  };
  return { client, pending };
}

function openStream(client: WhisperClient, maxPendingUtterances = 6) {
  const events: SttEvent[] = [];
  const stream = createLocalSttProvider(CONFIG, { client, options: { maxPendingUtterances } }).open({ callId: "call-1", language: "en" }, (event) => events.push(event));
  const feed = (audio: Buffer, ms: number) => {
    for (let i = 0; i < ms / 20; i += 1) stream.sendAudio(audio);
  };
  /** One utterance: 400 ms of speech, then the 500 ms of quiet that ends it. */
  const say = () => {
    feed(SPEECH, 400);
    feed(QUIET, 500);
  };
  return { events, stream, feed, say };
}

describe("STT_PROVIDER=local stream", () => {
  it("speech-started at once; after the quiet one request; its answer becomes the final, then utterance-end", async () => {
    const { client, pending } = manualClient();
    const { events, feed, say } = openStream(client);
    feed(QUIET, 200);
    say();
    assert.deepEqual(events, [{ type: "speech-started", segment: 1, atMs: 200 }]);
    assert.equal(pending.length, 1);
    assert.equal(parseWav(pending[0]?.wav ?? Buffer.alloc(0)).sampleRate, 16_000);
    pending[0]?.resolve({ text: "Hello there.", confidence: 0.91 });
    await settle();
    assert.deepEqual(events.slice(1), [
      { type: "transcript", segment: 1, isFinal: true, text: "Hello there.", startMs: 200, endMs: 600, confidence: 0.91 },
      { type: "utterance-end", segment: 1, atMs: 1100 },
    ]);
  });

  it("one request at a time: a slow first answer keeps the second utterance's final after it (speaking order)", async () => {
    const { client, pending } = manualClient();
    const { events, say } = openStream(client);
    say();
    say();
    assert.equal(pending.length, 1, "the second waits for the first");
    pending[0]?.resolve({ text: "first", confidence: null });
    await settle();
    assert.equal(pending.length, 2);
    pending[1]?.resolve({ text: "second", confidence: null });
    await settle();
    const order = events.filter((event) => event.type !== "speech-started").map((event) => (event.type === "transcript" ? event.text : `${event.type}#${String("segment" in event ? event.segment : "")}`));
    assert.deepEqual(order, ["first", "utterance-end#1", "second", "utterance-end#2"]);
  });

  it("an empty answer (noise, a cough) gives utterance-end without a final", async () => {
    const { client, pending } = manualClient();
    const { events, say } = openStream(client);
    say();
    pending[0]?.resolve({ text: "", confidence: null });
    await settle();
    assert.deepEqual(events.map((event) => event.type), ["speech-started", "utterance-end"]);
  });

  it("failures lose only that utterance: one error per kind until a request succeeds again", async () => {
    const { client, pending } = manualClient();
    const { events, say } = openStream(client);
    const answer = async (index: number, outcome: WhisperTranscription | WhisperRequestError) => {
      say();
      const request = pending[index];
      if (outcome instanceof WhisperRequestError) request?.reject(outcome);
      else request?.resolve(outcome);
      await settle();
    };
    await answer(0, new WhisperRequestError("unavailable", "CONNECTION"));
    await answer(1, new WhisperRequestError("unavailable", "CONNECTION"));
    await answer(2, new WhisperRequestError("rejected", "HTTP_400"));
    await answer(3, { text: "back again", confidence: null });
    await answer(4, new WhisperRequestError("unavailable", "TIMEOUT"));
    const summary = events.filter((event) => event.type !== "speech-started").map((event) => (event.type === "error" ? `error:${event.code}` : event.type === "transcript" ? event.text : event.type));
    assert.deepEqual(summary, [
      "error:provider-unavailable",
      "utterance-end",
      "utterance-end",
      "error:provider-rejected",
      "utterance-end",
      "back again",
      "utterance-end",
      "error:provider-unavailable",
      "utterance-end",
    ]);
    assert.ok(events.every((event) => event.type !== "error" || !event.retryable));
  });

  it("a full queue drops the newest utterance (one audio-dropped); its utterance-end still comes, in order", async () => {
    const { client, pending } = manualClient();
    const { events, say } = openStream(client, 1);
    say(); // being transcribed
    say(); // waiting (the queue holds 1)
    say(); // dropped
    say(); // dropped (no second error)
    assert.deepEqual(events.filter((event) => event.type === "error"), [{ type: "error", code: "audio-dropped", retryable: false }]);
    pending[0]?.resolve({ text: "one", confidence: null });
    await settle();
    pending[1]?.resolve({ text: "two", confidence: null });
    await settle();
    assert.equal(pending.length, 2, "dropped utterances are never sent");
    const tail = events.filter((event) => event.type === "transcript" || event.type === "utterance-end").map((event) => (event.type === "transcript" ? event.text : `end#${String(event.segment)}`));
    assert.deepEqual(tail, ["one", "end#1", "two", "end#2", "end#3", "end#4"]);
  });

  it("finish() sends the utterance still in progress and resolves after its final; close() aborts and stays silent", async () => {
    const { client, pending } = manualClient();
    const { events, stream, feed } = openStream(client);
    feed(SPEECH, 600);
    let finished = false;
    const done = stream.finish().then(() => {
      finished = true;
    });
    stream.sendAudio(SPEECH); // ignored after finish()
    assert.equal(pending.length, 1);
    await settle();
    assert.equal(finished, false);
    pending[0]?.resolve({ text: "last words", confidence: null });
    await done;
    assert.deepEqual(events.slice(-2).map((event) => event.type), ["transcript", "utterance-end"]);

    const second = manualClient();
    const open = openStream(second.client);
    open.say();
    const signal = second.pending[0]?.signal;
    const count = open.events.length;
    open.stream.close();
    assert.equal(signal?.aborted, true);
    second.pending[0]?.resolve({ text: "too late", confidence: null });
    await settle();
    assert.equal(open.events.length, count, "nothing after close()");
    await open.stream.finish();
  });

  it("the provider is named local and speaks English (the .en models; D9)", () => {
    const provider = createLocalSttProvider(CONFIG);
    assert.equal(provider.name, "local");
    assert.deepEqual(provider.languages, ["en"]);
  });
});
