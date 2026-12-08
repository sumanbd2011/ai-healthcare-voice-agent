import { logger } from "../../../utils/logger.js";
import { decodeMulaw, MULAW_SAMPLE_RATE } from "../audio/mulaw.js";
import type { MediaStreamHandler, MediaStreamHandlerFactory, MediaStreamSession } from "./media-stream-session.js";

/** Tuning for the echo's tiny energy detector. Times are measured in audio, not on the clock. */
export interface EchoOptions {
  /** RMS (16-bit linear) at or above which a frame counts as speech. */
  speechThreshold: number;
  /** This much speech in a row starts an utterance (and interrupts playback). */
  speechStartMs: number;
  /** This much quiet ends an utterance. */
  endSilenceMs: number;
  /** Utterances with less speech than this (coughs, clicks) are not played back. */
  minUtteranceMs: number;
  /** Longer utterances are played back without waiting for silence. */
  maxUtteranceMs: number;
  /** Audio kept from just before the speech started, so the first syllable is not cut. */
  preRollMs: number;
}

export const DEFAULT_ECHO_OPTIONS: EchoOptions = {
  speechThreshold: 500,
  speechStartMs: 60,
  endSilenceMs: 700,
  minUtteranceMs: 200,
  maxUtteranceMs: 10_000,
  preRollMs: 200,
};

const samplesIn = (ms: number) => (ms * MULAW_SAMPLE_RATE) / 1000;

function rms(frame: Uint8Array): number {
  const samples = decodeMulaw(frame);
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.sqrt(sum / samples.length);
}

type EchoState = "listening" | "recording" | "playing";

/**
 * DEVELOPMENT ONLY (`DEV_MEDIA_ECHO`): a stand-in for the voice agent until Phases 5–7 build it.
 * It answers each caller utterance by playing it back, the way the agent will answer, so the
 * whole outbound path is exercised on a real or local call:
 *   speech, then 700 ms of quiet → the utterance is sent back as `media` + a `mark`;
 *   the caller speaks while it plays → `clear` (barge-in), and the new utterance is recorded;
 *   the mark comes back → playback finished, listening again.
 * Audio stays in memory for one utterance (at most 10 s) and is never logged.
 */
export function createEchoHandler(session: MediaStreamSession, options: EchoOptions = DEFAULT_ECHO_OPTIONS): MediaStreamHandler {
  const startSamples = samplesIn(options.speechStartMs);
  const endSilenceSamples = samplesIn(options.endSilenceMs);
  const minSamples = samplesIn(options.minUtteranceMs);
  const maxSamples = samplesIn(options.maxUtteranceMs);
  const preRollSamples = samplesIn(options.preRollMs);

  let state: EchoState = "listening";
  /** Listening/playing: the most recent frames (pre-roll + the speech run so far). */
  let recent: Uint8Array[] = [];
  let recentSamples = 0;
  let speechRun = 0;
  /** Recording: the utterance so far, and the quiet at its end. */
  let utterance: Uint8Array[] = [];
  let utteranceSamples = 0;
  let speechSamples = 0;
  let silence = 0;
  let playingMark: string | undefined;
  let replies = 0;

  function remember(frame: Uint8Array): void {
    recent.push(frame);
    recentSamples += frame.length;
    // Keep the pre-roll plus whatever speech run is under way.
    const keep = preRollSamples + speechRun;
    while (recent.length > 1 && recentSamples - (recent[0]?.length ?? 0) >= keep) {
      recentSamples -= recent.shift()?.length ?? 0;
    }
  }

  function startRecording(): void {
    if (state === "playing") {
      // Barge-in: the caller talks over the reply. Stop it now; Twilio then echoes the mark.
      session.clear();
      playingMark = undefined;
      logger.debug("Echo interrupted by the caller", { callId: session.callId });
    }
    state = "recording";
    utterance = recent;
    utteranceSamples = recentSamples;
    speechSamples = speechRun;
    recent = [];
    recentSamples = 0;
    speechRun = 0;
    silence = 0;
  }

  function finishUtterance(): void {
    const frames = utterance;
    const samples = utteranceSamples;
    const speech = speechSamples;
    utterance = [];
    utteranceSamples = 0;
    speechSamples = 0;
    silence = 0;
    if (speech < minSamples) {
      state = "listening";
      return;
    }
    replies += 1;
    for (const frame of frames) session.sendAudio(frame);
    playingMark = `echo-${replies}`;
    session.sendMark(playingMark);
    state = "playing";
    logger.debug("Echo playing an utterance back", { callId: session.callId, seconds: samples / MULAW_SAMPLE_RATE });
  }

  return {
    onAudio(frame) {
      const speech = rms(frame) >= options.speechThreshold;
      if (state === "recording") {
        utterance.push(frame);
        utteranceSamples += frame.length;
        if (speech) speechSamples += frame.length;
        silence = speech ? 0 : silence + frame.length;
        if (silence >= endSilenceSamples || utteranceSamples >= maxSamples) finishUtterance();
        return;
      }
      speechRun = speech ? speechRun + frame.length : 0;
      remember(frame);
      if (speechRun >= startSamples) startRecording();
    },
    onMark(name) {
      if (state === "playing" && name === playingMark) {
        playingMark = undefined;
        state = "listening";
      }
    },
  };
}

export function createEchoHandlerFactory(options: EchoOptions = DEFAULT_ECHO_OPTIONS): MediaStreamHandlerFactory {
  return (session) => createEchoHandler(session, options);
}
