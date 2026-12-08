/**
 * G.711 μ-law: the telephone codec Twilio Media Streams use (8 kHz, mono, 1 byte per sample).
 * It squeezes a 16-bit sample into 8 bits on a logarithmic scale: quiet sounds keep their
 * detail, loud ones lose some. 160 bytes = 160 samples = 20 ms of audio.
 */

/** Twilio's frame: 20 ms at 8 kHz = 160 μ-law bytes. */
export const MULAW_SAMPLE_RATE = 8000;
export const MULAW_FRAME_MS = 20;
export const MULAW_FRAME_BYTES = (MULAW_SAMPLE_RATE * MULAW_FRAME_MS) / 1000;

const BIAS = 0x84;
const CLIP = 32635;

/** One 16-bit linear PCM sample → one μ-law byte. */
export function encodeMulawSample(sample: number): number {
  let magnitude = Math.abs(Math.trunc(sample));
  const sign = sample < 0 ? 0x80 : 0;
  if (magnitude > CLIP) magnitude = CLIP;
  magnitude += BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (magnitude & mask) === 0 && exponent > 0; mask >>= 1) exponent -= 1;
  const mantissa = (magnitude >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

/** One μ-law byte → one 16-bit linear PCM sample. */
export function decodeMulawSample(byte: number): number {
  const value = ~byte & 0xff;
  const exponent = (value >> 4) & 0x07;
  const magnitude = ((((value & 0x0f) << 3) + BIAS) << exponent) - BIAS;
  return (value & 0x80) === 0 ? magnitude : -magnitude;
}

export function encodeMulaw(samples: Int16Array): Buffer {
  const out = Buffer.allocUnsafe(samples.length);
  for (let i = 0; i < samples.length; i += 1) out[i] = encodeMulawSample(samples[i] ?? 0);
  return out;
}

export function decodeMulaw(bytes: Uint8Array): Int16Array {
  const out = new Int16Array(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) out[i] = decodeMulawSample(bytes[i] ?? 0xff);
  return out;
}

/** Loudness of a μ-law frame: the RMS of its 16-bit linear samples (0 for an empty frame). */
export function mulawRms(bytes: Uint8Array): number {
  if (bytes.length === 0) return 0;
  let sum = 0;
  for (const byte of bytes) {
    const sample = decodeMulawSample(byte);
    sum += sample * sample;
  }
  return Math.sqrt(sum / bytes.length);
}

/** Splits μ-law audio into 20 ms frames (the last one may be shorter). */
export function toFrames(audio: Uint8Array, frameBytes = MULAW_FRAME_BYTES): Buffer[] {
  const frames: Buffer[] = [];
  for (let offset = 0; offset < audio.length; offset += frameBytes) {
    frames.push(Buffer.from(audio.subarray(offset, Math.min(offset + frameBytes, audio.length))));
  }
  return frames;
}

/** Duration of μ-law audio at 8 kHz in seconds (1 byte = 1 sample). */
export function mulawSeconds(bytes: number): number {
  return bytes / MULAW_SAMPLE_RATE;
}
