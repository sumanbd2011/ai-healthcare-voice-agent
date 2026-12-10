import { mulawSeconds } from "../audio/mulaw.js";
import type { TwilioOutboundMessage } from "./twilio-media.schemas.js";

/** The part of a `ws` WebSocket the session needs (tests may pass a fake). */
export interface MediaSocket {
  readonly bufferedAmount: number;
  send(text: string): void;
}

export interface MediaStreamStats {
  /** Inbound (caller) audio frames and bytes received. */
  mediaFrames: number;
  mediaBytes: number;
  /** Missing sequence numbers (frames Twilio sent that never arrived, or arrived out of order). */
  sequenceGaps: number;
  dtmfDigits: number;
  /** Audio frames we sent to Twilio, and those skipped because the socket was backed up. */
  outboundFrames: number;
  outboundDropped: number;
  marksSent: number;
  /** Marks Twilio echoed back: the audio before them has finished playing. */
  marksPlayed: number;
}

/** Why a stream ended. */
export type MediaStreamEndReason = "stop" | "socket-closed" | "idle-timeout" | "server-shutdown" | "protocol-violation";

/**
 * Something that consumes a live call's audio (Phase 5: speech-to-text; later: the voice agent).
 * Called synchronously from the socket's message handler: keep it fast, queue heavy work.
 */
export interface MediaStreamHandler {
  onAudio?(frame: Buffer, timestampMs: number): void;
  /** A mark we sent has been played to the caller. */
  onMark?(name: string): void;
  /** A key pressed by the caller. Never log the digit: callers type dates of birth and numbers. */
  onDtmf?(digit: string): void;
  /**
   * The stream ended. May return a promise (speech-to-text finishing the last utterance): the
   * call's end is recorded and broadcast after it settles, waiting at most
   * `MEDIA_HANDLER_END_TIMEOUT_MS`, so whoever sees "ended" can read the whole transcript.
   */
  onEnd?(reason: MediaStreamEndReason): void | Promise<void>;
}

export type MediaStreamHandlerFactory = (session: MediaStreamSession) => MediaStreamHandler | undefined;

export interface MediaStreamSessionInit {
  callId: string;
  callSid: string;
  streamSid: string;
  socket: MediaSocket;
  /** Above this many unsent bytes, outbound audio frames are skipped (backpressure). */
  maxBufferedBytes: number;
}

/**
 * One accepted Media Stream (after a valid `start`). Counts what arrives and lets the server
 * talk back: `sendAudio` (μ-law to play), `sendMark` (tell me when playback reaches here),
 * `clear` (stop playing now: the caller interrupted).
 */
export class MediaStreamSession {
  readonly callId: string;
  readonly callSid: string;
  readonly streamSid: string;
  readonly stats: MediaStreamStats = {
    mediaFrames: 0,
    mediaBytes: 0,
    sequenceGaps: 0,
    dtmfDigits: 0,
    outboundFrames: 0,
    outboundDropped: 0,
    marksSent: 0,
    marksPlayed: 0,
  };
  private readonly socket: MediaSocket;
  private readonly maxBufferedBytes: number;
  private readonly pendingMarks = new Set<string>();
  private lastSequence: number | undefined;

  constructor({ callId, callSid, streamSid, socket, maxBufferedBytes }: MediaStreamSessionInit) {
    this.callId = callId;
    this.callSid = callSid;
    this.streamSid = streamSid;
    this.socket = socket;
    this.maxBufferedBytes = maxBufferedBytes;
  }

  /** Marks sent whose audio has not finished playing yet. */
  get marksPending(): readonly string[] {
    return [...this.pendingMarks];
  }

  get audioSeconds(): number {
    return mulawSeconds(this.stats.mediaBytes);
  }

  /** Every message after `start` carries the next sequence number; a jump means lost messages. */
  recordSequence(sequenceNumber: number): void {
    if (this.lastSequence !== undefined && sequenceNumber > this.lastSequence + 1) {
      this.stats.sequenceGaps += sequenceNumber - this.lastSequence - 1;
    }
    if (this.lastSequence === undefined || sequenceNumber > this.lastSequence) this.lastSequence = sequenceNumber;
  }

  recordAudio(bytes: number): void {
    this.stats.mediaFrames += 1;
    this.stats.mediaBytes += bytes;
  }

  recordDtmf(): void {
    this.stats.dtmfDigits += 1;
  }

  /** Twilio echoed a mark. Returns false for a mark we never sent (or already saw). */
  recordMarkPlayed(name: string): boolean {
    if (!this.pendingMarks.delete(name)) return false;
    this.stats.marksPlayed += 1;
    return true;
  }

  /**
   * Queues μ-law audio for the caller. Returns false (and counts a drop) when the socket is backed
   * up: a skipped 20 ms frame is a tiny glitch, while waiting would delay everything after it.
   */
  sendAudio(mulaw: Uint8Array): boolean {
    if (this.socket.bufferedAmount >= this.maxBufferedBytes) {
      this.stats.outboundDropped += 1;
      return false;
    }
    this.send({ event: "media", streamSid: this.streamSid, media: { payload: Buffer.from(mulaw).toString("base64") } });
    this.stats.outboundFrames += 1;
    return true;
  }

  /** Control messages are tiny and must not be lost: always sent. */
  sendMark(name: string): void {
    this.pendingMarks.add(name);
    this.stats.marksSent += 1;
    this.send({ event: "mark", streamSid: this.streamSid, mark: { name } });
  }

  /** Stops playback at Twilio. Twilio then echoes every pending mark. */
  clear(): void {
    this.send({ event: "clear", streamSid: this.streamSid });
  }

  private send(message: TwilioOutboundMessage): void {
    this.socket.send(JSON.stringify(message));
  }
}
