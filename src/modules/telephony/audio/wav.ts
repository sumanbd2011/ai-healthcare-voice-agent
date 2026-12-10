import { encodeMulaw, MULAW_SAMPLE_RATE } from "./mulaw.js";

/**
 * Minimal WAV (RIFF) reading and writing for telephone audio: mono, 8 kHz, either μ-law
 * (format 7, 8 bits) or linear PCM (format 1, 16 bits little-endian). Anything else is refused
 * with a clear message rather than resampled: convert it first (e.g. with Audacity or ffmpeg).
 */

const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_MULAW = 7;

export interface WavAudio {
  format: "pcm16" | "mulaw";
  sampleRate: number;
  channels: number;
  /** The raw sample bytes of the "data" chunk. */
  data: Buffer;
}

export class WavFormatError extends Error {
  override readonly name = "WavFormatError";
}

/** Reads the fmt and data chunks of a WAV file (other chunks, e.g. "fact" or "LIST", are skipped). */
export function parseWav(file: Buffer): WavAudio {
  if (file.length < 12 || file.toString("ascii", 0, 4) !== "RIFF" || file.toString("ascii", 8, 12) !== "WAVE") {
    throw new WavFormatError("Not a WAV file (missing RIFF/WAVE header)");
  }
  let format: WavAudio["format"] | undefined;
  let sampleRate = 0;
  let channels = 0;
  let data: Buffer | undefined;
  for (let offset = 12; offset + 8 <= file.length; ) {
    const id = file.toString("ascii", offset, offset + 4);
    const size = file.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (body + size > file.length) throw new WavFormatError(`WAV chunk "${id}" is truncated`);
    if (id === "fmt ") {
      if (size < 16) throw new WavFormatError("WAV fmt chunk is too short");
      const code = file.readUInt16LE(body);
      channels = file.readUInt16LE(body + 2);
      sampleRate = file.readUInt32LE(body + 4);
      const bitsPerSample = file.readUInt16LE(body + 14);
      if (code === WAVE_FORMAT_MULAW && bitsPerSample === 8) format = "mulaw";
      else if (code === WAVE_FORMAT_PCM && bitsPerSample === 16) format = "pcm16";
      else throw new WavFormatError(`Unsupported WAV encoding (format ${code}, ${bitsPerSample} bits): use μ-law 8-bit or PCM 16-bit`);
    } else if (id === "data") {
      data = file.subarray(body, body + size);
    }
    offset = body + size + (size % 2); // chunks are padded to an even length
  }
  if (format === undefined) throw new WavFormatError("WAV file has no fmt chunk");
  if (data === undefined) throw new WavFormatError("WAV file has no data chunk");
  return { format, sampleRate, channels, data };
}

/** The audio of a WAV file as μ-law 8 kHz mono (what Twilio sends), converting PCM16 if needed. */
export function readTelephoneWav(file: Buffer): Buffer {
  const wav = parseWav(file);
  if (wav.channels !== 1 || wav.sampleRate !== MULAW_SAMPLE_RATE) {
    throw new WavFormatError(`Telephone audio must be mono 8000 Hz (got ${wav.channels} channel(s), ${wav.sampleRate} Hz)`);
  }
  if (wav.format === "mulaw") return Buffer.from(wav.data);
  const samples = new Int16Array(Math.floor(wav.data.length / 2));
  for (let i = 0; i < samples.length; i += 1) samples[i] = wav.data.readInt16LE(i * 2);
  return encodeMulaw(samples);
}

/** A μ-law 8 kHz mono WAV file (fmt with cbSize, a "fact" chunk as the spec asks for non-PCM data). */
export function buildMulawWav(mulaw: Uint8Array, sampleRate = MULAW_SAMPLE_RATE): Buffer {
  const fmt = Buffer.alloc(8 + 18);
  fmt.write("fmt ", 0, "ascii");
  fmt.writeUInt32LE(18, 4);
  fmt.writeUInt16LE(WAVE_FORMAT_MULAW, 8);
  fmt.writeUInt16LE(1, 10); // channels
  fmt.writeUInt32LE(sampleRate, 12);
  fmt.writeUInt32LE(sampleRate, 16); // byte rate: 1 byte per sample
  fmt.writeUInt16LE(1, 20); // block align
  fmt.writeUInt16LE(8, 22); // bits per sample
  fmt.writeUInt16LE(0, 24); // cbSize
  const fact = Buffer.alloc(12);
  fact.write("fact", 0, "ascii");
  fact.writeUInt32LE(4, 4);
  fact.writeUInt32LE(mulaw.length, 8);
  const dataHeader = Buffer.alloc(8);
  dataHeader.write("data", 0, "ascii");
  dataHeader.writeUInt32LE(mulaw.length, 4);
  const padding = Buffer.alloc(mulaw.length % 2);
  const body = Buffer.concat([Buffer.from("WAVE", "ascii"), fmt, fact, dataHeader, mulaw, padding]);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0, "ascii");
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

/** A 16-bit linear PCM mono WAV file (the canonical 44-byte header), e.g. 16 kHz audio for Whisper. */
export function buildPcm16Wav(samples: Int16Array, sampleRate: number): Buffer {
  const dataBytes = samples.length * 2;
  const file = Buffer.alloc(44 + dataBytes);
  file.write("RIFF", 0, "ascii");
  file.writeUInt32LE(36 + dataBytes, 4);
  file.write("WAVE", 8, "ascii");
  file.write("fmt ", 12, "ascii");
  file.writeUInt32LE(16, 16);
  file.writeUInt16LE(WAVE_FORMAT_PCM, 20);
  file.writeUInt16LE(1, 22); // channels
  file.writeUInt32LE(sampleRate, 24);
  file.writeUInt32LE(sampleRate * 2, 28); // byte rate
  file.writeUInt16LE(2, 32); // block align
  file.writeUInt16LE(16, 34); // bits per sample
  file.write("data", 36, "ascii");
  file.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i += 1) file.writeInt16LE(samples[i] ?? 0, 44 + i * 2);
  return file;
}
