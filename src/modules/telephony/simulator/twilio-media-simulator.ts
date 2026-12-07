import { WebSocket } from "ws";

import { MULAW_FRAME_MS, toFrames } from "../audio/mulaw.js";
import { twilioSignature } from "../twilio-signature.js";
import { fakeSid } from "./twilio-webhook-simulator.js";

export interface TwilioMediaSimulatorOptions {
  /** Where the socket really goes, e.g. ws://127.0.0.1:3000/ws/v1/twilio/media (what ngrok forwards to). */
  targetUrl: string;
  /** The <Stream url> from our TwiML: the URL Twilio connects to and signs. */
  streamUrl: string;
  accountSid: string;
  authToken: string;
  callSid: string;
  /** The <Parameter>s from the TwiML (callId, streamToken). */
  customParameters: Readonly<Record<string, string>>;
  /** Replace the computed X-Twilio-Signature ("" = send none). */
  signatureOverride?: string;
  /** Extra handshake headers (tests: an Origin, a request ID). */
  headers?: Readonly<Record<string, string>>;
  /**
   * true: behave in real time (frames every 20 ms, marks echoed when the audio before them has
   * "played"). false (default): as fast as possible, marks echoed at once (tests).
   */
  realtime?: boolean;
}

/** The handshake was answered with an HTTP error instead of a WebSocket. */
export class MediaUpgradeRefusedError extends Error {
  override readonly name = "MediaUpgradeRefusedError";
  readonly statusCode: number;
  readonly body: string;

  constructor(statusCode: number, body: string) {
    super(`Media Stream upgrade refused: HTTP ${statusCode}`);
    this.statusCode = statusCode;
    this.body = body;
  }
}

/** What the server sent us (Twilio's view of the bidirectional stream). */
export interface SimulatorInbox {
  audioFrames: number;
  audioBytes: number;
  marks: string[];
  clears: number;
}

/**
 * A stand-in for Twilio's side of a Media Stream, with the documented message shapes
 * (https://www.twilio.com/docs/voice/media-streams/websocket-messages):
 *   connected → start (customParameters from the TwiML) → media × N (160-byte μ-law, Base64) → stop,
 * one `sequenceNumber` counter for everything after `connected`, a handshake signed like Twilio
 * signs it (X-Twilio-Signature over the stream URL, no parameters). Playback is emulated too: a
 * `mark` from the server is echoed once the audio queued before it has played, and `clear` echoes
 * every pending mark at once. Fictional SIDs and synthetic audio only; nothing talks to Twilio.
 */
export class TwilioMediaSimulator {
  readonly streamSid = fakeSid("MZ");
  readonly inbox: SimulatorInbox = { audioFrames: 0, audioBytes: 0, marks: [], clears: 0 };
  /** Marks we echoed back to the server, in order. */
  readonly echoedMarks: string[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  private readonly socket: WebSocket;
  private readonly options: TwilioMediaSimulatorOptions;
  private sequence = 0;
  private chunk = 0;
  private playbackEndsAt = 0;
  private readonly pendingMarks = new Map<string, NodeJS.Timeout>();

  private constructor(socket: WebSocket, options: TwilioMediaSimulatorOptions) {
    this.socket = socket;
    this.options = options;
    this.closed = new Promise((resolve) => socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() })));
    socket.on("message", (data: Buffer) => this.onServerMessage(data.toString("utf8")));
  }

  /** Opens the WebSocket like Twilio does. Rejects with MediaUpgradeRefusedError on an HTTP answer. */
  static connect(options: TwilioMediaSimulatorOptions): Promise<TwilioMediaSimulator> {
    const signature = options.signatureOverride ?? twilioSignature(options.authToken, options.streamUrl);
    const headers: Record<string, string> = { "User-Agent": "Twilio.TmeWs/1.0 (simulated)", ...options.headers };
    if (signature !== "") headers["X-Twilio-Signature"] = signature;
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(options.targetUrl, { headers });
      const simulator = new TwilioMediaSimulator(socket, options); // listeners before any message
      socket.once("open", () => resolve(simulator));
      socket.once("unexpected-response", (request, response) => {
        let body = "";
        response.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
        response.on("end", () => {
          request.destroy();
          reject(new MediaUpgradeRefusedError(response.statusCode ?? 0, body));
        });
      });
      socket.once("error", reject);
    });
  }

  get isOpen(): boolean {
    return this.socket.readyState === WebSocket.OPEN;
  }

  /** Sends anything (tests: malformed or out-of-order messages; bytes go as a binary frame). */
  sendRaw(message: unknown): void {
    if (!this.isOpen) return;
    if (message instanceof Uint8Array) this.socket.send(message, { binary: true });
    else this.socket.send(typeof message === "string" ? message : JSON.stringify(message));
  }

  private nextSequence(): string {
    this.sequence += 1;
    return String(this.sequence);
  }

  sendConnected(): void {
    this.sendRaw({ event: "connected", protocol: "Call", version: "1.0.0" });
  }

  sendStart(customParameters: Readonly<Record<string, string>> = this.options.customParameters): void {
    this.sendRaw({
      event: "start",
      sequenceNumber: this.nextSequence(),
      start: {
        accountSid: this.options.accountSid,
        streamSid: this.streamSid,
        callSid: this.options.callSid,
        tracks: ["inbound"],
        mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 },
        customParameters,
      },
      streamSid: this.streamSid,
    });
  }

  /** One frame of caller audio (normally 160 μ-law bytes = 20 ms). */
  sendMedia(frame: Uint8Array): void {
    this.chunk += 1;
    this.sendRaw({
      event: "media",
      sequenceNumber: this.nextSequence(),
      media: {
        track: "inbound",
        chunk: String(this.chunk),
        timestamp: String((this.chunk - 1) * MULAW_FRAME_MS),
        payload: Buffer.from(frame).toString("base64"),
      },
      streamSid: this.streamSid,
    });
  }

  /** A key press. */
  sendDtmf(digit: string): void {
    this.sendRaw({ event: "dtmf", streamSid: this.streamSid, sequenceNumber: this.nextSequence(), dtmf: { track: "inbound_track", digit } });
  }

  /** The caller hung up (or the call left <Connect>). */
  sendStop(): void {
    this.sendRaw({
      event: "stop",
      sequenceNumber: this.nextSequence(),
      streamSid: this.streamSid,
      stop: { accountSid: this.options.accountSid, callSid: this.options.callSid },
    });
  }

  /** Streams μ-law audio as 20 ms frames: paced in real time, or as fast as possible. */
  async playAudio(mulaw: Uint8Array): Promise<number> {
    const frames = toFrames(mulaw);
    const startedAt = Date.now();
    for (const [index, frame] of frames.entries()) {
      if (!this.isOpen) return index;
      if (this.options.realtime === true) {
        // Against an absolute schedule, so timer jitter never accumulates.
        const due = startedAt + index * MULAW_FRAME_MS - Date.now();
        if (due > 0) await new Promise((resolve) => setTimeout(resolve, due));
      }
      this.sendMedia(frame);
    }
    return frames.length;
  }

  /** A whole call: connected → start → audio → stop, then waits for the server to close. */
  async run(mulaw: Uint8Array): Promise<{ framesSent: number; close: { code: number; reason: string } }> {
    this.sendConnected();
    this.sendStart();
    const framesSent = await this.playAudio(mulaw);
    this.sendStop();
    return { framesSent, close: await this.closed };
  }

  /** Waits until the server closes the socket. */
  async close(): Promise<void> {
    if (this.socket.readyState !== WebSocket.CLOSED) this.socket.terminate();
    for (const timer of this.pendingMarks.values()) clearTimeout(timer);
    this.pendingMarks.clear();
    await this.closed;
  }

  private onServerMessage(text: string): void {
    let message: { event?: unknown; media?: { payload?: unknown }; mark?: { name?: unknown } };
    try {
      message = JSON.parse(text) as typeof message;
    } catch {
      return;
    }
    const realtime = this.options.realtime === true;
    if (message.event === "media" && typeof message.media?.payload === "string") {
      const bytes = Buffer.from(message.media.payload, "base64").length;
      this.inbox.audioFrames += 1;
      this.inbox.audioBytes += bytes;
      if (realtime) this.playbackEndsAt = Math.max(Date.now(), this.playbackEndsAt) + bytes / 8; // 8 bytes per ms
    } else if (message.event === "mark" && typeof message.mark?.name === "string") {
      const name = message.mark.name;
      this.inbox.marks.push(name);
      const delay = realtime ? Math.max(0, this.playbackEndsAt - Date.now()) : 0;
      this.pendingMarks.set(name, setTimeout(() => this.echoMark(name), delay));
    } else if (message.event === "clear") {
      this.inbox.clears += 1;
      this.playbackEndsAt = 0;
      for (const [name, timer] of this.pendingMarks) {
        clearTimeout(timer);
        this.echoMark(name);
      }
    }
  }

  private echoMark(name: string): void {
    this.pendingMarks.delete(name);
    this.echoedMarks.push(name);
    this.sendRaw({ event: "mark", sequenceNumber: this.nextSequence(), streamSid: this.streamSid, mark: { name } });
  }
}
