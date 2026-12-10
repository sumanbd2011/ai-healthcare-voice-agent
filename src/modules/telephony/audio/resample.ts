/**
 * Doubling the sample rate (8 kHz telephone audio → 16 kHz, what Whisper expects).
 *
 * The original samples are kept as they are; a new sample is computed between each pair with a
 * half-band interpolation filter (a windowed sinc). Plain linear interpolation would also work, but
 * it leaves mirror images of the voice above 4 kHz, which the speech model then "hears" as hiss.
 */

/** Filter taps on each side of the new sample: 16 in all (enough for speech; cheap). */
const HALF_TAPS = 8;

/** h[m] weights the input samples m + 0.5 positions away; normalized so a constant signal stays constant. */
const TAPS: readonly number[] = (() => {
  const raw: number[] = [];
  for (let m = 0; m < HALF_TAPS; m += 1) {
    const t = m + 0.5;
    const sinc = Math.sin(Math.PI * t) / (Math.PI * t);
    // Blackman window over ±HALF_TAPS: 1 at the centre, 0 at the edges.
    const window = 0.42 + 0.5 * Math.cos((Math.PI * t) / HALF_TAPS) + 0.08 * Math.cos((2 * Math.PI * t) / HALF_TAPS);
    raw.push(sinc * window);
  }
  const gain = 2 * raw.reduce((sum, value) => sum + value, 0);
  return raw.map((value) => value / gain);
})();

/** 2× upsampling: `out[2n] = in[n]`, `out[2n + 1]` interpolated (edges repeat the first/last sample). */
export function upsample2x(input: Int16Array): Int16Array {
  const length = input.length;
  const output = new Int16Array(length * 2);
  const at = (index: number): number => input[Math.min(length - 1, Math.max(0, index))] ?? 0;
  for (let n = 0; n < length; n += 1) {
    output[2 * n] = at(n);
    let sum = 0;
    for (let m = 0; m < HALF_TAPS; m += 1) sum += (TAPS[m] ?? 0) * (at(n - m) + at(n + 1 + m));
    output[2 * n + 1] = Math.max(-32768, Math.min(32767, Math.round(sum)));
  }
  return output;
}
