import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import {
  decodeMulaw,
  decodeMulawSample,
  encodeMulaw,
  encodeMulawSample,
  MULAW_FRAME_BYTES,
  mulawSeconds,
  toFrames,
} from "../../src/modules/telephony/audio/mulaw.js";
import { buildMulawWav, parseWav, readTelephoneWav, WavFormatError } from "../../src/modules/telephony/audio/wav.js";
import { CALLER_AUDIO_FIXTURE, synthesizeCallerMulaw, synthesizeCallerPcm } from "../../src/modules/telephony/simulator/synthetic-audio.js";

/** A minimal PCM WAV (format 1) for the conversion tests. */
function pcmWav(samples: Int16Array, { sampleRate = 8000, channels = 1 } = {}): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, i) => data.writeInt16LE(sample, i * 2));
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

describe("G.711 μ-law", () => {
  it("matches the standard table at the reference points", () => {
    assert.equal(encodeMulawSample(0), 0xff); // silence
    assert.equal(decodeMulawSample(0xff), 0);
    assert.equal(decodeMulawSample(0x80), 32124); // loudest positive
    assert.equal(decodeMulawSample(0x00), -32124); // loudest negative
    assert.equal(encodeMulawSample(32767), 0x80); // clipped
    assert.equal(encodeMulawSample(-32768), 0x00);
    assert.equal(encodeMulawSample(-1), 0x7f);
  });

  it("every byte survives decode → encode unchanged (except the duplicate zero, 0x7F ↔ 0xFF)", () => {
    for (let byte = 0; byte < 256; byte += 1) {
      const expected = byte === 0x7f ? 0xff : byte;
      assert.equal(encodeMulawSample(decodeMulawSample(byte)), expected, `byte ${byte}`);
    }
  });

  it("round trips 16-bit audio within μ-law's logarithmic error (≤ ~3 % of the sample)", () => {
    const samples = Int16Array.from({ length: 2000 }, (_, i) => Math.round(Math.sin(i / 7) * 12000));
    const decoded = decodeMulaw(encodeMulaw(samples));
    samples.forEach((sample, i) => {
      assert.ok(Math.abs((decoded[i] ?? 0) - sample) <= Math.max(8, Math.abs(sample) * 0.035), `sample ${i}`);
    });
  });

  it("splits audio into 20 ms frames of 160 bytes (8000 bytes = 1 s)", () => {
    assert.equal(MULAW_FRAME_BYTES, 160);
    const frames = toFrames(Buffer.alloc(400, 0xff));
    assert.deepEqual(frames.map((frame) => frame.length), [160, 160, 80]);
    assert.equal(mulawSeconds(8000), 1);
  });
});

describe("WAV files", () => {
  it("a μ-law WAV we build parses back to the same audio", () => {
    const audio = synthesizeCallerMulaw(0.5);
    const wav = parseWav(buildMulawWav(audio));
    assert.deepEqual({ format: wav.format, sampleRate: wav.sampleRate, channels: wav.channels }, { format: "mulaw", sampleRate: 8000, channels: 1 });
    assert.deepEqual(wav.data, audio);
    assert.deepEqual(readTelephoneWav(buildMulawWav(audio)), audio);
  });

  it("an odd-length data chunk is padded and still read exactly", () => {
    const audio = Buffer.from([1, 2, 3]);
    assert.deepEqual(readTelephoneWav(buildMulawWav(audio)), audio);
  });

  it("PCM 16-bit 8 kHz mono is converted to μ-law", () => {
    const samples = synthesizeCallerPcm(0.25);
    assert.deepEqual(readTelephoneWav(pcmWav(samples)), encodeMulaw(samples));
  });

  it("refuses what Twilio would not send: stereo, 16 kHz, not a WAV, other encodings", () => {
    const samples = new Int16Array(16);
    assert.throws(() => readTelephoneWav(pcmWav(samples, { channels: 2 })), /mono 8000 Hz/);
    assert.throws(() => readTelephoneWav(pcmWav(samples, { sampleRate: 16000 })), /mono 8000 Hz/);
    assert.throws(() => readTelephoneWav(Buffer.from("ID3 not a wav file")), WavFormatError);
    const float = pcmWav(samples);
    float.writeUInt16LE(3, 20); // IEEE float
    assert.throws(() => readTelephoneWav(float), /Unsupported WAV encoding/);
    assert.throws(() => parseWav(pcmWav(samples).subarray(0, 40)), /truncated|no data/);
  });
});

describe("The synthetic caller fixture", () => {
  it("is 4 s of μ-law 8 kHz mono (200 frames), speech-like: loud syllables and quiet pauses", async () => {
    const audio = readTelephoneWav(await readFile(CALLER_AUDIO_FIXTURE));
    assert.equal(audio.length, 32_000);
    assert.equal(toFrames(audio).length, 200);
    const pcm = decodeMulaw(audio);
    const peak = (from: number, to: number) => Math.max(...Array.from(pcm.subarray(from * 8, to * 8), Math.abs));
    assert.ok(peak(0, 300) < 100, "the first 300 ms are only a faint noise floor");
    assert.ok(peak(400, 620) > 5000, "the first syllable is loud");
    assert.ok(peak(0, 4000) < 32124, "never clipped");
  });

  it("the committed file is what the generator produces (regenerate: audio-fixture.cli.ts)", async () => {
    const committed = decodeMulaw(readTelephoneWav(await readFile(CALLER_AUDIO_FIXTURE)));
    const generated = decodeMulaw(synthesizeCallerMulaw());
    assert.equal(committed.length, generated.length);
    // Tolerance: one μ-law step, in case floating-point Math differs on another platform.
    committed.forEach((sample, i) => assert.ok(Math.abs(sample - (generated[i] ?? 0)) <= Math.max(16, Math.abs(sample) * 0.07), `sample ${i}`));
  });
});
