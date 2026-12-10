import type { IncomingMessage } from "node:http";

import WebSocket from "ws";

import type { DeepgramConfig } from "../../../../interfaces/app-config.interface.js";
import { logger } from "../../../../utils/logger.js";
import { MULAW_SAMPLE_RATE } from "../../../telephony/audio/mulaw.js";
import { STT_PROVIDER_LANGUAGES } from "../stt.constants.js";
import type { SttErrorCode, SttEvent, SttProvider, SttStream, SttStreamOptions } from "../stt.types.js";
import { DeepgramResultAssembler } from "./deepgram-assembler.js";
import { DEEPGRAM_CLOSE_STREAM, DEEPGRAM_KEEP_ALIVE, parseDeepgramMessage } from "./deepgram-messages.js";

/** Timings (defaults from Deepgram's guidance; tests shorten them). */
export interface DeepgramTimings {
  /** KeepAlive after this long with nothing sent (Deepgram closes after ~12 s; they suggest 3–5 s). */
  keepAliveMs: number;
  /** Ping the server this often... */
  pingIntervalMs: number;
  /** ...and treat the connection as dead after this long without any frame from it (silent drops). */
  watchdogMs: number;
  /** Reconnect delays (jittered ±20 %); after the last one fails, transcription stops for the call. */
  backoffMs: readonly number[];
  /**
   * A (re)connection counts as healthy, and the backoff starts again from the first delay, after its
   * first message from Deepgram or this long open. Not at the handshake: a server that accepts and
   * then closes at once would otherwise be retried for ever (each time replaying the buffer).
   */
  stableMs: number;
  /** Audio kept for replay after a reconnect (from the last final position). Older audio is dropped. */
  maxBufferMs: number;
  /** Replay speed limit (Deepgram: at most 1.25× real time). */
  replaySpeed: number;
  /** How often the replay queue sends a slice. */
  pumpIntervalMs: number;
  handshakeTimeoutMs: number;
  /** `finish()`: how long to wait for the remaining results after CloseStream. */
  finishTimeoutMs: number;
}

export const DEFAULT_DEEPGRAM_TIMINGS: DeepgramTimings = {
  keepAliveMs: 3000,
  pingIntervalMs: 1000,
  watchdogMs: 3000,
  backoffMs: [250, 500, 1000, 2000, 4000, 8000],
  stableMs: 10_000,
  maxBufferMs: 60_000,
  replaySpeed: 1.25,
  pumpIntervalMs: 100,
  handshakeTimeoutMs: 5000,
  finishTimeoutMs: 5000,
};

export interface DeepgramProviderOptions {
  timings?: Partial<DeepgramTimings>;
  /** Every server text frame, raw (stt:check --record saves them as fixtures). Contains transcripts: PHI. */
  onRawMessage?: (text: string) => void;
}

/** Handshake answers that will not get better by retrying (bad key, no access, no credit). */
const FATAL_HANDSHAKE_STATUSES: ReadonlySet<number> = new Set([400, 401, 402, 403]);

export function deepgramListenUrl(config: DeepgramConfig, language: string): string {
  const url = new URL(config.listenUrl);
  const params: Record<string, string> = {
    encoding: "mulaw",
    sample_rate: String(MULAW_SAMPLE_RATE),
    channels: "1",
    model: config.model,
    language,
    interim_results: "true",
    endpointing: String(config.endpointingMs),
    utterance_end_ms: String(config.utteranceEndMs),
    vad_events: "true",
    smart_format: "true",
    punctuate: "true",
  };
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  return url.toString();
}

interface BufferedFrame {
  /** Audio position of the frame's first sample (ms since the call's first frame). */
  startMs: number;
  frame: Uint8Array;
}

const frameMs = (frame: Uint8Array) => (frame.length * 1000) / MULAW_SAMPLE_RATE;

/**
 * One call's Deepgram connection. `sendAudio` never blocks: audio is kept in a buffer (from the last
 * final position) and sent at once while connected; after a drop it reconnects with backoff and
 * replays the unconfirmed audio at ≤ 1.25× real time, offsetting Deepgram's times (they restart at 0)
 * and dropping duplicate finals (DeepgramResultAssembler). The API key travels only in the
 * Authorization header; nothing here logs audio, text or the key.
 */
export class DeepgramSttStream implements SttStream {
  private readonly url: string;
  private readonly apiKey: string;
  private readonly callId: string;
  private readonly timings: DeepgramTimings;
  private readonly onEvent: (event: SttEvent) => void;
  private readonly onRawMessage: ((text: string) => void) | undefined;
  private readonly assembler: DeepgramResultAssembler;

  private socket: WebSocket | null = null;
  private connected = false;
  private positionMs = 0;
  private buffer: BufferedFrame[] = [];
  /** Frames not yet sent on the current connection (replay backlog + live audio queued behind it). */
  private pending: Uint8Array[] = [];
  private attempt = 0;
  /** The current connection has proven itself (see `stableMs`). */
  private healthy = false;
  private openedAt = 0;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private tickTimer: NodeJS.Timeout | undefined;
  private pumpTimer: NodeJS.Timeout | undefined;
  private lastSentAt = 0;
  private lastServerAt = 0;
  /** No more audio or events: closed, finished, or given up. */
  private stopped = false;
  private finishing = false;
  private onSocketClosed: (() => void) | undefined;
  private outageReported = false;
  private dropReported = false;

  constructor(config: DeepgramConfig, options: SttStreamOptions, onEvent: (event: SttEvent) => void, providerOptions: DeepgramProviderOptions = {}) {
    this.url = deepgramListenUrl(config, options.language);
    this.apiKey = config.apiKey;
    this.callId = options.callId;
    this.timings = { ...DEFAULT_DEEPGRAM_TIMINGS, ...providerOptions.timings };
    this.onRawMessage = providerOptions.onRawMessage;
    this.onEvent = (event) => {
      if (!this.stopped || this.finishing) onEvent(event);
    };
    this.assembler = new DeepgramResultAssembler(this.onEvent);
    this.connect();
  }

  sendAudio(frame: Uint8Array): void {
    if (this.stopped || this.finishing) return;
    this.buffer.push({ startMs: this.positionMs, frame });
    this.positionMs += frameMs(frame);
    this.trimBuffer();
    if (!this.connected) return; // kept in the buffer; replayed when the connection is back
    if (this.pending.length > 0) this.pending.push(frame);
    else this.sendBinary(frame);
  }

  async finish(): Promise<void> {
    if (this.stopped) return;
    this.finishing = true;
    clearTimeout(this.reconnectTimer);
    const socket = this.socket;
    if (this.connected && socket !== null) {
      // Remaining audio first (no pacing: it is the end), then CloseStream: Deepgram sends the last
      // results and Metadata, then closes.
      for (const frame of this.pending.splice(0)) this.sendBinary(frame);
      socket.send(DEEPGRAM_CLOSE_STREAM);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.timings.finishTimeoutMs);
        timer.unref();
        // Also called by stop(): close() during finish() ends the wait at once.
        this.onSocketClosed = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    this.assembler.flush(this.positionMs);
    this.stop();
  }

  close(): void {
    this.stop();
  }

  private stop(): void {
    const finishWait = this.onSocketClosed;
    this.onSocketClosed = undefined;
    finishWait?.();
    this.stopped = true;
    this.finishing = false;
    this.connected = false;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.tickTimer);
    clearInterval(this.pumpTimer);
    this.pending = [];
    this.buffer = [];
    const socket = this.socket;
    this.socket = null;
    if (socket !== null) {
      socket.removeAllListeners();
      socket.on("error", () => undefined);
      socket.terminate();
    }
  }

  private connect(): void {
    const socket = new WebSocket(this.url, {
      headers: { Authorization: `Token ${this.apiKey}` },
      handshakeTimeout: this.timings.handshakeTimeoutMs,
      perMessageDeflate: false,
    });
    this.socket = socket;
    socket.on("open", () => {
      this.onOpen();
    });
    socket.on("message", (data, isBinary) => {
      this.lastServerAt = performance.now();
      if (isBinary) return;
      const text = data.toString();
      this.onRawMessage?.(text);
      const message = parseDeepgramMessage(text);
      if (message === null) return;
      if (message.type === "Error") this.report("provider-rejected", true);
      else this.markHealthy();
      this.assembler.handle(message);
    });
    socket.on("pong", () => {
      this.lastServerAt = performance.now();
    });
    socket.on("unexpected-response", (_req, res: IncomingMessage) => {
      const status = res.statusCode ?? 0;
      res.resume();
      socket.removeAllListeners();
      socket.on("error", () => undefined);
      socket.terminate();
      if (FATAL_HANDSHAKE_STATUSES.has(status)) {
        logger.error("Deepgram refused the connection; transcription stopped for this call", { callId: this.callId, status });
        this.report("provider-rejected", false);
        this.stop();
        return;
      }
      this.onDisconnected();
    });
    socket.on("error", (error) => {
      logger.debug("Deepgram socket error", { callId: this.callId, error: error.message });
    });
    socket.on("close", (code) => {
      if (this.socket !== socket) return;
      if (this.finishing) {
        this.connected = false;
        this.onSocketClosed?.();
        return;
      }
      logger.warn("Deepgram connection closed", { callId: this.callId, code });
      this.onDisconnected();
    });
  }

  private onOpen(): void {
    const now = performance.now();
    this.connected = true;
    this.lastServerAt = now;
    this.lastSentAt = now;
    if (this.attempt > 0) logger.info("Deepgram reconnected", { callId: this.callId, attempt: this.attempt });
    // The backoff restarts only once this connection proves itself (markHealthy), not here.
    this.healthy = false;
    this.openedAt = now;
    // Replay from the last final position: what Deepgram may not have transcribed for sure yet.
    const confirmed = this.assembler.confirmedMs;
    const replay = this.buffer.filter((buffered) => buffered.startMs + frameMs(buffered.frame) > confirmed);
    this.assembler.setConnectionOffset(replay[0]?.startMs ?? this.positionMs);
    this.pending = replay.map((buffered) => buffered.frame);
    if (this.pending.length > 0) this.startPump();
    this.tickTimer = setInterval(() => {
      this.tick();
    }, this.timings.pingIntervalMs);
    this.tickTimer.unref();
  }

  private onDisconnected(): void {
    this.connected = false;
    this.socket = null;
    clearInterval(this.tickTimer);
    clearInterval(this.pumpTimer);
    this.pending = [];
    if (this.stopped) return;
    const delay = this.timings.backoffMs[this.attempt];
    if (delay === undefined) {
      logger.error("Deepgram unreachable; transcription stopped for this call", { callId: this.callId, attempts: this.attempt });
      this.report("provider-unavailable", false);
      this.stop();
      return;
    }
    this.report("provider-unavailable", true);
    this.attempt += 1;
    const jittered = Math.round(delay * (0.8 + Math.random() * 0.4));
    this.reconnectTimer = setTimeout(() => {
      this.connect();
    }, jittered);
    this.reconnectTimer.unref();
  }

  private markHealthy(): void {
    if (this.healthy) return;
    this.healthy = true;
    this.attempt = 0;
    this.outageReported = false;
  }

  /** Every ping interval: keep-alive when idle, ping, and the silent-drop watchdog. */
  private tick(): void {
    const socket = this.socket;
    // While finishing, CloseStream is out: no KeepAlive, and no reconnect (finish() has its own timeout).
    if (!this.connected || socket === null || this.finishing) return;
    const now = performance.now();
    if (now - this.openedAt >= this.timings.stableMs) this.markHealthy();
    if (now - this.lastServerAt > this.timings.watchdogMs) {
      logger.warn("Deepgram connection silent; reconnecting", { callId: this.callId });
      socket.removeAllListeners();
      socket.on("error", () => undefined);
      socket.terminate();
      this.onDisconnected();
      return;
    }
    if (now - this.lastSentAt >= this.timings.keepAliveMs) {
      socket.send(DEEPGRAM_KEEP_ALIVE);
      this.lastSentAt = now;
    }
    socket.ping();
  }

  /** Sends the backlog at ≤ replaySpeed × real time; live audio queues behind it until it is empty. */
  private startPump(): void {
    clearInterval(this.pumpTimer);
    // Audio milliseconds we may send now; unused credit carries over, so the average never exceeds the limit.
    let creditMs = 0;
    this.pumpTimer = setInterval(() => {
      creditMs += this.timings.pumpIntervalMs * this.timings.replaySpeed;
      let next = this.pending[0];
      while (next !== undefined && creditMs >= frameMs(next) && this.connected) {
        this.pending.shift();
        this.sendBinary(next);
        creditMs -= frameMs(next);
        next = this.pending[0];
      }
      if (this.pending.length === 0) clearInterval(this.pumpTimer);
    }, this.timings.pumpIntervalMs);
    this.pumpTimer.unref();
  }

  private sendBinary(frame: Uint8Array): void {
    this.socket?.send(frame, { binary: true });
    this.lastSentAt = performance.now();
  }

  /** Keeps audio from the last final position, at most maxBufferMs (older audio is lost: reported once). */
  private trimBuffer(): void {
    const confirmed = this.assembler.confirmedMs;
    while (this.buffer.length > 1) {
      const first = this.buffer[0];
      if (first === undefined) break;
      const ends = first.startMs + frameMs(first.frame);
      const tooOld = this.positionMs - first.startMs > this.timings.maxBufferMs;
      if (ends > confirmed && !tooOld) break;
      this.buffer.shift();
      if (tooOld && ends > confirmed && !this.connected && !this.dropReported) {
        this.dropReported = true;
        logger.warn("Deepgram outage longer than the replay buffer; some audio will not be transcribed", { callId: this.callId });
        this.report("audio-dropped", true);
      }
    }
  }

  private report(code: SttErrorCode, retryable: boolean): void {
    if (code === "provider-unavailable" && retryable) {
      if (this.outageReported) return;
      this.outageReported = true;
    }
    this.onEvent({ type: "error", code, retryable });
  }
}

export function createDeepgramSttProvider(config: DeepgramConfig, options: DeepgramProviderOptions = {}): SttProvider {
  return {
    name: "deepgram",
    languages: STT_PROVIDER_LANGUAGES.deepgram,
    open(streamOptions, onEvent) {
      return new DeepgramSttStream(config, streamOptions, onEvent, options);
    },
  };
}
