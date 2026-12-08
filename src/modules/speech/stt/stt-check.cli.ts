/**
 * npm run stt:check [-- --audio path\to\file.wav] [--fast] [--record fixtures\deepgram\my-recording.json]
 *
 * Streams a telephone WAV (8 kHz mono, μ-law or 16-bit PCM; default: the synthetic caller fixture)
 * through the provider STT_PROVIDER selects (from .env), the way a call would: 20 ms frames in real
 * time (or --fast: all at once), then finish(). Prints every event with its audio position and,
 * for finals, the wall-clock latency from the moment the utterance's last audio was sent.
 * --record (STT_PROVIDER=deepgram only) saves Deepgram's raw messages as a fixture for the tests:
 * the Phase 9.3 live check replaces the hand-built fixtures with real recordings this way.
 *
 * A developer tool for YOUR test audio: it prints transcript text to this console (never to the
 * service logs). Use fictional speech only; never real patient audio. Refused in production.
 */
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";

import { loadConfig } from "../../../config/index.js";
import { MULAW_FRAME_BYTES, MULAW_FRAME_MS, mulawSeconds } from "../../telephony/audio/mulaw.js";
import { readTelephoneWav } from "../../telephony/audio/wav.js";
import { CALLER_AUDIO_FIXTURE } from "../../telephony/simulator/synthetic-audio.js";
import { createDeepgramSttProvider } from "./deepgram/deepgram-stt.provider.js";
import { createSttProvider } from "./stt-provider.factory.js";
import type { SttEvent, SttProvider } from "./stt.types.js";

const config = loadConfig();
if (config.isProduction) {
  console.error("stt:check is a development tool (NODE_ENV=production refused).");
  process.exit(1);
}

const { values } = parseArgs({
  options: {
    audio: { type: "string" },
    fast: { type: "boolean", default: false },
    record: { type: "string" },
  },
});

const recorded: unknown[] = [];
let provider: SttProvider | null;
if (values.record !== undefined) {
  if (config.speech.deepgram === null) {
    console.error("--record needs STT_PROVIDER=deepgram (it records Deepgram's own messages).");
    process.exit(1);
  }
  provider = createDeepgramSttProvider(config.speech.deepgram, { onRawMessage: (text) => recorded.push(JSON.parse(text)) });
} else {
  provider = createSttProvider(config.speech);
}
if (provider === null) {
  console.error("STT_PROVIDER=none: nothing to check. Set STT_PROVIDER in .env.");
  process.exit(1);
}

const audio = readTelephoneWav(await readFile(values.audio ?? CALLER_AUDIO_FIXTURE));
console.log(`${provider.name} (${config.speech.stt.language}): ${mulawSeconds(audio.length).toFixed(2)} s of audio, ${values.fast ? "all at once" : "real time"}`);

const startedAt = performance.now();
/** Wall-clock time each audio position was sent (index = frame number). */
const sentAt: number[] = [];
const latencies: number[] = [];
const wall = () => `${Math.round(performance.now() - startedAt)}`.padStart(6);

const stream = provider.open({ callId: "stt-check", language: config.speech.stt.language }, (event: SttEvent) => {
  switch (event.type) {
    case "speech-started":
      console.log(`${wall()} ms  #${event.segment} speech started at ${event.atMs} ms`);
      return;
    case "transcript": {
      const frame = Math.max(0, Math.ceil(event.endMs / MULAW_FRAME_MS) - 1);
      const sent = sentAt[Math.min(frame, sentAt.length - 1)];
      const latency = event.isFinal && sent !== undefined ? Math.round(performance.now() - sent) : null;
      if (latency !== null) latencies.push(latency);
      const kind = event.isFinal ? "FINAL  " : "interim";
      console.log(`${wall()} ms  #${event.segment} ${kind} [${event.startMs}–${event.endMs} ms]${latency === null ? "" : ` +${latency} ms`}  ${event.text}`);
      return;
    }
    case "utterance-end":
      console.log(`${wall()} ms  #${event.segment} utterance end at ${event.atMs} ms`);
      return;
    case "error":
      console.log(`${wall()} ms  error: ${event.code}${event.retryable ? " (retrying)" : ""}`);
      return;
  }
});

for (let offset = 0, index = 0; offset < audio.length; offset += MULAW_FRAME_BYTES, index += 1) {
  if (!values.fast) {
    const due = startedAt + index * MULAW_FRAME_MS - performance.now();
    if (due > 0) await new Promise((resolve) => setTimeout(resolve, due));
  }
  sentAt.push(performance.now());
  stream.sendAudio(audio.subarray(offset, offset + MULAW_FRAME_BYTES));
}
await stream.finish();

const sorted = [...latencies].sort((a, b) => a - b);
const median = sorted.length === 0 ? null : sorted[Math.floor((sorted.length - 1) / 2)];
console.log(`Done: ${latencies.length} final(s); final latency median ${median ?? "n/a"} ms, max ${sorted.at(-1) ?? "n/a"} ms (from the last audio of the utterance being sent; endpointing included)`);

if (values.record !== undefined) {
  const fixture = {
    source: `Recorded from the live Deepgram API (${config.speech.deepgram?.model ?? "?"}) by npm run stt:check on ${new Date().toISOString().slice(0, 10)}. Fictional speech only.`,
    messages: recorded,
  };
  await writeFile(values.record, `${JSON.stringify(fixture, null, 2)}\n`);
  console.log(`Saved ${recorded.length} Deepgram messages to ${values.record}`);
}
