/**
 * npx tsx src/modules/telephony/simulator/audio-fixture.cli.ts
 *
 * (Re)writes fixtures/audio/synthetic-caller-8k-mulaw.wav: the synthetic caller audio that
 * `npm run simulate:call` streams by default. A test checks the committed file still matches.
 */
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { buildMulawWav } from "../audio/wav.js";
import { CALLER_AUDIO_FIXTURE, synthesizeCallerMulaw } from "./synthetic-audio.js";

const audio = synthesizeCallerMulaw();
await writeFile(CALLER_AUDIO_FIXTURE, buildMulawWav(audio));
console.log(`Wrote ${fileURLToPath(CALLER_AUDIO_FIXTURE)} (${audio.length} bytes of μ-law, ${audio.length / 8000} s)`);
