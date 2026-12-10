import type { LocalSttConfig } from "../../../../interfaces/app-config.interface.js";
import { decodeMulaw } from "../../../telephony/audio/mulaw.js";
import { upsample2x } from "../../../telephony/audio/resample.js";
import { buildPcm16Wav } from "../../../telephony/audio/wav.js";
import { STT_PROVIDER_LANGUAGES } from "../stt.constants.js";
import type { SttErrorCode, SttEvent, SttProvider, SttStream } from "../stt.types.js";
import { UtteranceDetector, type UtteranceDetectorOptions, type UtteranceEnded, type UtteranceEvent } from "./utterance-detector.js";
import { createWhisperClient, WhisperRequestError, type WhisperClient } from "./whisper-client.js";

export interface LocalSttOptions {
  /** Utterances waiting for the server (beyond the one being transcribed); more → dropped + one `audio-dropped`. */
  maxPendingUtterances: number;
  speechThreshold: number;
  speechStartMs: number;
  preRollMs: number;
  tailMs: number;
}

export const DEFAULT_LOCAL_STT_OPTIONS: LocalSttOptions = {
  maxPendingUtterances: 6,
  speechThreshold: 500,
  speechStartMs: 60,
  preRollMs: 300,
  tailMs: 200,
};

const WHISPER_SAMPLE_RATE = 16_000;

/** μ-law 8 kHz → the WAV Whisper reads: 16-bit linear PCM, 16 kHz, mono. */
export function toWhisperWav(mulaw: Uint8Array): Buffer {
  return buildPcm16Wav(upsample2x(decodeMulaw(mulaw)), WHISPER_SAMPLE_RATE);
}

interface Job {
  utterance: UtteranceEnded;
  /** null: dropped (the queue was full); only its utterance-end is reported. */
  wav: Buffer | null;
}

/**
 * Speech-to-text with a local Whisper server, behind the same streaming contract as Deepgram:
 *  - our own VAD (UtteranceDetector) emits `speech-started` and cuts each utterance;
 *  - each utterance becomes one request, one at a time per call, so finals keep speaking order;
 *  - no interim results (Whisper reads whole clips): a final, then `utterance-end`;
 *  - an empty answer (noise, a cough) gives `utterance-end` without a final;
 *  - a failure loses that utterance only: one error per kind until a request succeeds again.
 */
export class LocalSttStream implements SttStream {
  private readonly client: WhisperClient;
  private readonly detector: UtteranceDetector;
  private readonly maxPending: number;
  private readonly onEvent: (event: SttEvent) => void;
  private readonly abort = new AbortController();
  private readonly queue: Job[] = [];
  private running = false;
  private idleWaiters: (() => void)[] = [];
  private finishing = false;
  private closed = false;
  private reportedError: SttErrorCode | null = null;
  private reportedDrop = false;

  constructor(client: WhisperClient, detector: UtteranceDetectorOptions, maxPending: number, onEvent: (event: SttEvent) => void) {
    this.client = client;
    this.detector = new UtteranceDetector(detector);
    this.maxPending = maxPending;
    this.onEvent = onEvent;
  }

  sendAudio(frame: Uint8Array): void {
    if (this.closed || this.finishing) return;
    this.handle(this.detector.push(frame));
  }

  finish(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (!this.finishing) {
      this.finishing = true;
      this.handle(this.detector.flush());
    }
    return this.idle();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.queue.length = 0;
    this.abort.abort();
    this.resolveIdle();
  }

  private handle(events: readonly UtteranceEvent[]): void {
    for (const event of events) {
      if (event.type === "started") {
        this.emit({ type: "speech-started", segment: event.segment, atMs: event.atMs });
      } else {
        this.enqueue(event);
      }
    }
  }

  private enqueue(utterance: UtteranceEnded): void {
    const full = this.queue.length >= this.maxPending;
    if (full && !this.reportedDrop) {
      this.reportedDrop = true;
      this.emit({ type: "error", code: "audio-dropped", retryable: false });
    }
    this.queue.push({ utterance, wav: full ? null : toWhisperWav(utterance.audio) });
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    for (let job = this.queue.shift(); job !== undefined && !this.closed; job = this.queue.shift()) {
      await this.process(job);
    }
    this.running = false;
    this.reportedDrop = false;
    this.resolveIdle();
  }

  private async process({ utterance, wav }: Job): Promise<void> {
    if (wav !== null) {
      try {
        const result = await this.client.transcribe(wav, this.abort.signal);
        this.reportedError = null;
        if (result.text !== "") {
          this.emit({
            type: "transcript",
            segment: utterance.segment,
            isFinal: true,
            text: result.text,
            startMs: utterance.startMs,
            endMs: utterance.speechEndMs,
            confidence: result.confidence,
          });
        }
      } catch (error) {
        if (this.closed) return;
        const code: SttErrorCode = error instanceof WhisperRequestError ? (error.kind === "rejected" ? "provider-rejected" : "provider-unavailable") : "internal";
        if (this.reportedError !== code) this.emit({ type: "error", code, retryable: false });
        this.reportedError = code;
      }
    }
    this.emit({ type: "utterance-end", segment: utterance.segment, atMs: utterance.atMs });
  }

  private idle(): Promise<void> {
    if (!this.running && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private resolveIdle(): void {
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  private emit(event: SttEvent): void {
    if (!this.closed) this.onEvent(event);
  }
}

export function createLocalSttProvider(
  config: LocalSttConfig,
  overrides: { client?: WhisperClient; options?: Partial<LocalSttOptions> } = {},
): SttProvider {
  const options = { ...DEFAULT_LOCAL_STT_OPTIONS, ...overrides.options };
  const client = overrides.client ?? createWhisperClient({ url: config.url, timeoutMs: config.timeoutMs });
  const detector: UtteranceDetectorOptions = {
    speechThreshold: options.speechThreshold,
    speechStartMs: options.speechStartMs,
    endpointingMs: config.endpointingMs,
    maxUtteranceMs: config.maxUtteranceMs,
    preRollMs: options.preRollMs,
    tailMs: options.tailMs,
  };
  return {
    name: "local",
    languages: STT_PROVIDER_LANGUAGES.local,
    open(_options, onEvent) {
      return new LocalSttStream(client, detector, options.maxPendingUtterances, onEvent);
    },
  };
}
