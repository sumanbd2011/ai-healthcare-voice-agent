import { encodeMulaw, MULAW_SAMPLE_RATE } from "../audio/mulaw.js";

/**
 * Deterministic, synthetic "caller" audio for the Media Streams simulator: voiced syllables (a
 * pitch contour with vowel-like harmonics) separated by pauses over a faint noise floor. It is
 * speech-LIKE, not speech: no real voice, so no PHI, and the same bytes on every run.
 */

/** Vowel formants (Hz): what makes "a", "e", "o" sound different. */
const VOWELS = [
  { f1: 730, f2: 1090 },
  { f1: 530, f2: 1840 },
  { f1: 570, f2: 840 },
  { f1: 300, f2: 2290 },
] as const;

/** [start s, length s, vowel index, base pitch Hz] for each syllable. */
const SYLLABLES: readonly (readonly [number, number, number, number])[] = [
  [0.4, 0.22, 0, 130],
  [0.66, 0.18, 1, 138],
  [0.88, 0.26, 2, 126],
  [1.5, 0.2, 3, 142],
  [1.74, 0.24, 0, 132],
  [2.02, 0.3, 1, 120],
  [2.75, 0.2, 2, 136],
  [2.99, 0.22, 3, 128],
  [3.25, 0.34, 0, 116],
];

export const SYNTHETIC_CALLER_SECONDS = 4;

/** 16-bit PCM samples at 8 kHz. */
export function synthesizeCallerPcm(seconds = SYNTHETIC_CALLER_SECONDS): Int16Array {
  const total = Math.round(seconds * MULAW_SAMPLE_RATE);
  const samples = new Int16Array(total);
  let seed = 0x2f6b1d;
  for (let i = 0; i < total; i += 1) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff; // tiny LCG: deterministic noise floor
    samples[i] = Math.round(((seed / 0x7fffffff) * 2 - 1) * 40);
  }
  for (const [start, length, vowelIndex, pitch] of SYLLABLES) {
    const vowel = VOWELS[vowelIndex] ?? VOWELS[0];
    const first = Math.round(start * MULAW_SAMPLE_RATE);
    const count = Math.round(length * MULAW_SAMPLE_RATE);
    let phase = 0;
    for (let n = 0; n < count && first + n < total; n += 1) {
      const progress = n / count;
      const envelope = Math.sin(Math.PI * progress) ** 0.6; // smooth attack and decay
      const f0 = pitch * (1 + 0.08 * Math.sin(2 * Math.PI * progress) - 0.05 * progress);
      phase += (2 * Math.PI * f0) / MULAW_SAMPLE_RATE;
      let value = 0;
      for (let harmonic = 1; harmonic * f0 < 3400; harmonic += 1) {
        const frequency = harmonic * f0;
        const weight =
          Math.exp(-(((frequency - vowel.f1) / 160) ** 2)) + 0.6 * Math.exp(-(((frequency - vowel.f2) / 220) ** 2)) + 0.15 / harmonic;
        value += weight * Math.sin(harmonic * phase);
      }
      const index = first + n;
      samples[index] = Math.max(-32768, Math.min(32767, (samples[index] ?? 0) + Math.round(value * 5200 * envelope)));
    }
  }
  return samples;
}

/** The same audio as μ-law bytes: what Twilio would send for a caller. */
export function synthesizeCallerMulaw(seconds = SYNTHETIC_CALLER_SECONDS): Buffer {
  return encodeMulaw(synthesizeCallerPcm(seconds));
}

/** The committed fixture (repository root), resolved from src/ or dist/ alike. */
export const CALLER_AUDIO_FIXTURE = new URL("../../../../fixtures/audio/synthetic-caller-8k-mulaw.wav", import.meta.url);
