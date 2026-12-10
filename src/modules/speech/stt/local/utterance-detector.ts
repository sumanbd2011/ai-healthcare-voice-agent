import { MULAW_SAMPLE_RATE, mulawRms } from "../../../telephony/audio/mulaw.js";

/**
 * Cuts a call's audio into utterances for a speech model that is not streaming (Whisper reads a
 * whole clip at once). A simple energy VAD, measured in AUDIO time so the same frames always give
 * the same cuts:
 *  - `speechStartMs` of loud frames in a row start an utterance;
 *  - `endpointingMs` of quiet end it (the caller has finished);
 *  - an utterance reaching `maxUtteranceMs` is cut there, so every clip fits the model's window;
 *  - `preRollMs` of the audio before the start is kept: the first sound of a word is often quiet.
 */
export interface UtteranceDetectorOptions {
  /** RMS (16-bit linear) at or above which a frame counts as speech. */
  speechThreshold: number;
  speechStartMs: number;
  endpointingMs: number;
  maxUtteranceMs: number;
  preRollMs: number;
  /** Quiet kept after the last speech frame when an utterance ends on quiet. */
  tailMs: number;
}

export interface UtteranceStarted {
  type: "started";
  segment: number;
  /** Where the speech began (the pre-roll is before this). */
  atMs: number;
}

export interface UtteranceEnded {
  type: "ended";
  segment: number;
  startMs: number;
  /** End of the last speech frame. */
  speechEndMs: number;
  /** Where the cut was made (the audio position when it was detected). */
  atMs: number;
  reason: "quiet" | "max-length" | "finish";
  /** μ-law 8 kHz: pre-roll + speech + a short tail. */
  audio: Buffer;
}

export type UtteranceEvent = UtteranceStarted | UtteranceEnded;

interface Frame {
  bytes: Uint8Array;
  ms: number;
}

interface Current {
  segment: number;
  startMs: number;
  frames: Frame[];
  ms: number;
  speechEndMs: number;
  silenceMs: number;
}

const frameMsOf = (frame: Uint8Array): number => (frame.length * 1000) / MULAW_SAMPLE_RATE;

export class UtteranceDetector {
  private readonly options: UtteranceDetectorOptions;
  private positionMs = 0;
  private segments = 0;
  /** While idle: the pre-roll plus the current run of loud frames. */
  private recent: Frame[] = [];
  private recentMs = 0;
  private speechRunMs = 0;
  private current: Current | null = null;

  constructor(options: UtteranceDetectorOptions) {
    this.options = options;
  }

  push(bytes: Uint8Array): UtteranceEvent[] {
    const frame = { bytes, ms: frameMsOf(bytes) };
    this.positionMs += frame.ms;
    const speech = mulawRms(bytes) >= this.options.speechThreshold;
    const current = this.current;
    if (current === null) return this.idle(frame, speech);

    current.frames.push(frame);
    current.ms += frame.ms;
    if (speech) {
      current.speechEndMs = this.positionMs;
      current.silenceMs = 0;
    } else {
      current.silenceMs += frame.ms;
    }
    if (current.silenceMs >= this.options.endpointingMs) return [this.end(current, "quiet")];
    if (current.ms >= this.options.maxUtteranceMs) return [this.end(current, "max-length")];
    return [];
  }

  /** The audio has ended: the utterance in progress (if any) ends here. */
  flush(): UtteranceEvent[] {
    return this.current === null ? [] : [this.end(this.current, "finish")];
  }

  private idle(frame: Frame, speech: boolean): UtteranceEvent[] {
    this.recent.push(frame);
    this.recentMs += frame.ms;
    this.speechRunMs = speech ? this.speechRunMs + frame.ms : 0;
    // Keep the pre-roll plus the loud run, nothing older.
    while (this.recent.length > 0 && this.recentMs - (this.recent[0]?.ms ?? 0) >= this.options.preRollMs + this.speechRunMs) {
      this.recentMs -= this.recent.shift()?.ms ?? 0;
    }
    if (this.speechRunMs < this.options.speechStartMs) return [];
    this.segments += 1;
    const startMs = this.positionMs - this.speechRunMs;
    this.current = { segment: this.segments, startMs, frames: this.recent, ms: this.recentMs, speechEndMs: this.positionMs, silenceMs: 0 };
    this.recent = [];
    this.recentMs = 0;
    this.speechRunMs = 0;
    return [{ type: "started", segment: this.segments, atMs: startMs }];
  }

  private end(current: Current, reason: UtteranceEnded["reason"]): UtteranceEnded {
    this.current = null;
    const frames = [...current.frames];
    if (reason !== "max-length") {
      // Drop the quiet after the speech, beyond a short tail.
      let quietMs = current.silenceMs;
      while (frames.length > 0 && quietMs - (frames.at(-1)?.ms ?? 0) >= this.options.tailMs) quietMs -= frames.pop()?.ms ?? 0;
    }
    return {
      type: "ended",
      segment: current.segment,
      startMs: current.startMs,
      speechEndMs: current.speechEndMs,
      atMs: this.positionMs,
      reason,
      audio: Buffer.concat(frames.map((frame) => frame.bytes)),
    };
  }
}
