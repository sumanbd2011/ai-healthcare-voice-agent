import { MULAW_SAMPLE_RATE, mulawRms } from "../../telephony/audio/mulaw.js";
import { STT_PROVIDER_LANGUAGES } from "./stt.constants.js";
import type { SttEvent, SttProvider, SttStream, SttStreamOptions } from "./stt.types.js";

/** What the simulated caller "says", in order (cycled). Fictional; a clinic receptionist call. */
export const DEFAULT_SIMULATED_SCRIPT: readonly string[] = [
  "Hello, I would like to book an appointment.",
  "My name is Rahim Uddin.",
  "Is a doctor free on Monday morning?",
  "Yes, half past nine works for me.",
  "Thank you, goodbye.",
];

export interface SimulatedSttOptions {
  script: readonly string[];
  /** RMS (16-bit linear) at or above which a frame counts as speech. */
  speechThreshold: number;
  /** This much speech in a row starts an utterance. */
  speechStartMs: number;
  /** Endpointing: this much quiet ends the utterance (final + utterance-end). */
  endpointingMs: number;
  /** An interim result after every this much speech. */
  interimIntervalMs: number;
  /** How fast the scripted words are "heard": one word per this much speech. */
  msPerWord: number;
  /** An utterance this long is finalized without waiting for quiet. */
  maxUtteranceMs: number;
}

export const DEFAULT_SIMULATED_STT_OPTIONS: SimulatedSttOptions = {
  script: DEFAULT_SIMULATED_SCRIPT,
  speechThreshold: 500,
  speechStartMs: 60,
  endpointingMs: 500,
  interimIntervalMs: 300,
  msPerWord: 250,
  maxUtteranceMs: 15_000,
};

interface Utterance {
  segment: number;
  startMs: number;
  words: string[];
  /** Speech heard so far (quiet inside the utterance not counted). */
  voicedMs: number;
  /** Words already shown in an interim result. */
  wordsShown: number;
  nextInterimAtMs: number;
  /** Audio position of the last speech frame's end. */
  lastSpeechEndMs: number;
}

/**
 * A deterministic stand-in for a streaming STT service. It cannot understand audio: it finds
 * speech by loudness (like a simple VAD) and "transcribes" each utterance as the next line of its
 * script, revealing words as the caller speaks (interim results), then the whole line once the
 * caller has been quiet for `endpointingMs` (final + utterance-end). Everything is measured in audio
 * time, so a test feeding frames gets exactly the same events on every run.
 */
export class SimulatedSttStream implements SttStream {
  private readonly options: SimulatedSttOptions;
  private readonly onEvent: (event: SttEvent) => void;
  private positionMs = 0;
  private speechRunMs = 0;
  private silenceMs = 0;
  private segments = 0;
  private current: Utterance | null = null;
  private closed = false;

  constructor(options: SimulatedSttOptions, onEvent: (event: SttEvent) => void) {
    this.options = options;
    this.onEvent = onEvent;
  }

  sendAudio(frame: Uint8Array): void {
    if (this.closed) return;
    const frameMs = (frame.length * 1000) / MULAW_SAMPLE_RATE;
    this.positionMs += frameMs;
    const speech = mulawRms(frame) >= this.options.speechThreshold;
    const utterance = this.current;
    if (utterance === null) {
      this.speechRunMs = speech ? this.speechRunMs + frameMs : 0;
      if (this.speechRunMs >= this.options.speechStartMs) this.startUtterance();
      return;
    }
    if (speech) {
      utterance.voicedMs += frameMs;
      utterance.lastSpeechEndMs = this.positionMs;
      this.silenceMs = 0;
    } else {
      this.silenceMs += frameMs;
    }
    if (utterance.voicedMs >= utterance.nextInterimAtMs) this.interim(utterance);
    if (this.silenceMs >= this.options.endpointingMs || this.positionMs - utterance.startMs >= this.options.maxUtteranceMs) {
      this.endUtterance(utterance);
    }
  }

  finish(): Promise<void> {
    if (!this.closed && this.current !== null) this.endUtterance(this.current);
    this.closed = true;
    return Promise.resolve();
  }

  close(): void {
    this.closed = true;
  }

  private startUtterance(): void {
    this.segments += 1;
    const { script } = this.options;
    const line = script.length === 0 ? "" : (script[(this.segments - 1) % script.length] ?? "");
    const utterance: Utterance = {
      segment: this.segments,
      startMs: this.positionMs - this.speechRunMs,
      words: line.split(/\s+/).filter((word) => word.length > 0),
      voicedMs: this.speechRunMs,
      wordsShown: 0,
      nextInterimAtMs: this.options.interimIntervalMs,
      lastSpeechEndMs: this.positionMs,
    };
    this.current = utterance;
    this.speechRunMs = 0;
    this.silenceMs = 0;
    this.onEvent({ type: "speech-started", segment: utterance.segment, atMs: utterance.startMs });
  }

  private interim(utterance: Utterance): void {
    utterance.nextInterimAtMs += this.options.interimIntervalMs;
    // Never the whole line in an interim: the final is what completes it.
    const heard = Math.min(utterance.words.length - 1, Math.floor(utterance.voicedMs / this.options.msPerWord));
    if (heard <= utterance.wordsShown) return;
    utterance.wordsShown = heard;
    this.onEvent({
      type: "transcript",
      segment: utterance.segment,
      isFinal: false,
      text: utterance.words.slice(0, heard).join(" "),
      startMs: utterance.startMs,
      endMs: utterance.lastSpeechEndMs,
      confidence: 0.8,
    });
  }

  private endUtterance(utterance: Utterance): void {
    this.current = null;
    this.silenceMs = 0;
    this.speechRunMs = 0;
    this.onEvent({
      type: "transcript",
      segment: utterance.segment,
      isFinal: true,
      text: utterance.words.join(" "),
      startMs: utterance.startMs,
      endMs: utterance.lastSpeechEndMs,
      confidence: 0.95,
    });
    this.onEvent({ type: "utterance-end", segment: utterance.segment, atMs: this.positionMs });
  }
}

export function createSimulatedSttProvider(overrides: Partial<SimulatedSttOptions> = {}): SttProvider {
  const options = { ...DEFAULT_SIMULATED_STT_OPTIONS, ...overrides };
  return {
    name: "simulated",
    languages: STT_PROVIDER_LANGUAGES.simulated,
    open(_options: SttStreamOptions, onEvent) {
      return new SimulatedSttStream(options, onEvent);
    },
  };
}
