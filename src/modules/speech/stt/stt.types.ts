import type { SttProviderName } from "./stt.constants.js";

/**
 * The speech-to-text contract every provider implements (simulated now; local Whisper in 5.7,
 * Deepgram in 5.3). Audio in: Twilio's format, 8 kHz μ-law mono, usually 20 ms frames.
 * Events out, positioned in AUDIO time (ms since the stream's first frame), so they line up with
 * the call's audio whatever the provider's speed. Transcript text is PHI: never logged.
 */

export interface SttStreamOptions {
  callId: string;
  /** BCP 47 (e.g. "en"); one the provider lists in `languages`. */
  language: string;
}

/** The caller started speaking (a new utterance, `segment` counts them from 1). */
export interface SttSpeechStarted {
  type: "speech-started";
  segment: number;
  atMs: number;
}

/**
 * Text for an utterance. Interim results (`isFinal: false`) may still change and are replaced by
 * the next one for the same segment; the final result is the provider's last word on it.
 */
export interface SttTranscript {
  type: "transcript";
  segment: number;
  isFinal: boolean;
  text: string;
  /** Where the words are in the audio. */
  startMs: number;
  endMs: number;
  /** 0–1 when the provider reports one. */
  confidence: number | null;
}

/** Endpointing: the caller has finished this utterance (the agent may answer now). */
export interface SttUtteranceEnd {
  type: "utterance-end";
  segment: number;
  atMs: number;
}

export const STT_ERROR_CODES = ["provider-unavailable", "provider-rejected", "audio-dropped", "internal"] as const;
export type SttErrorCode = (typeof STT_ERROR_CODES)[number];

/** Never carries the provider's own message (it may echo audio-derived text). */
export interface SttError {
  type: "error";
  code: SttErrorCode;
  /** true: the provider is retrying (audio may be late, not lost). */
  retryable: boolean;
}

export type SttEvent = SttSpeechStarted | SttTranscript | SttUtteranceEnd | SttError;

export interface SttStream {
  /** One frame of caller audio. Must return at once: a slow provider buffers or drops, never blocks the call. */
  sendAudio(frame: Uint8Array): void;
  /** The audio has ended: deliver what is still pending (e.g. the final of an unfinished utterance), then stop. */
  finish(): Promise<void>;
  /** Stop at once; no more events. */
  close(): void;
}

export interface SttProvider {
  readonly name: Exclude<SttProviderName, "none">;
  readonly languages: readonly string[];
  /** Opens one stream per call. Connecting (for network providers) happens inside, in the background. */
  open(options: SttStreamOptions, onEvent: (event: SttEvent) => void): SttStream;
}
