import type { AuthenticatedUser } from "../../interfaces/auth.interface.js";
import { AudioStreamTracker } from "./audio-stream-tracker.js";
import { CLOSE_CODES, MAX_PROTOCOL_VIOLATIONS, type CloseCode } from "./realtime.constants.js";
import type { ServerMessage } from "./realtime.schemas.js";

/** The parts of a `ws` WebSocket this class uses (a small interface keeps it unit-testable). */
export interface RealtimeSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  ping(): void;
}

/** Same value as WebSocket.OPEN; duplicated so this file doesn't depend on `ws`. */
const OPEN = 1;

export interface ConnectionLimits {
  maxBufferedBytes: number;
  rateLimit: { maxMessages: number; windowMs: number };
}

export type RateLimitDecision =
  | { allowed: true }
  | {
      allowed: false;
      retryAfterMs: number;
      /** Only the first rejected message in a window gets an error reply (no reply amplification). */
      notify: boolean;
      /** More than twice the limit in one window: deliberate flooding → close 1008. */
      abusive: boolean;
    };

export interface SendOptions {
  /**
   * May be skipped when the client is behind (stats, broadcasts). Non-droppable
   * messages (replies, errors) close a too-slow client instead of being lost silently.
   */
  droppable?: boolean;
}

export interface ConnectionSummary {
  connectionId: string;
  requestId: string;
  userId: string;
  roles: readonly string[];
  connectedAt: string;
  lastSeenAt: string;
  messagesReceived: number;
  messagesSent: number;
  messagesDropped: number;
  messagesRejected: number;
  protocolViolations: number;
  bufferedBytes: number;
  channels: string[];
  audio: { framesReceived: number; missingFrames: number; duplicates: number };
}

interface RealtimeConnectionOptions {
  id: string;
  requestId: string;
  user: AuthenticatedUser;
  socket: RealtimeSocket;
  limits: ConnectionLimits;
  now?: () => number;
}

/** One live WebSocket session: identity, health, counters, rate limit and safe sending. */
export class RealtimeConnection {
  readonly id: string;
  readonly requestId: string;
  readonly user: AuthenticatedUser;
  readonly connectedAt: Date;
  readonly channels = new Set<string>();
  readonly audio = new AudioStreamTracker();

  lastSeenAt: Date;
  /** Cleared before each heartbeat ping, set again by the pong (or any message). */
  isAlive = true;
  messagesReceived = 0;
  messagesSent = 0;
  /** Outgoing droppable messages skipped because of backpressure. */
  messagesDropped = 0;
  /** Incoming messages discarded by the rate limit. */
  messagesRejected = 0;
  protocolViolations = 0;

  private readonly socket: RealtimeSocket;
  private readonly limits: ConnectionLimits;
  private readonly now: () => number;
  private windowStartedAt: number;
  private windowCount = 0;
  private windowNotified = false;
  private resolveClosed!: () => void;
  /** Resolves once the underlying socket has closed. */
  readonly closed = new Promise<void>((resolve) => (this.resolveClosed = resolve));

  constructor({ id, requestId, user, socket, limits, now = Date.now }: RealtimeConnectionOptions) {
    this.id = id;
    this.requestId = requestId;
    this.user = user;
    this.socket = socket;
    this.limits = limits;
    this.now = now;
    this.connectedAt = new Date(now());
    this.lastSeenAt = this.connectedAt;
    this.windowStartedAt = now();
  }

  get isOpen(): boolean {
    return this.socket.readyState === OPEN;
  }

  markAlive(): void {
    this.isAlive = true;
    this.lastSeenAt = new Date(this.now());
  }

  recordIncoming(): void {
    this.messagesReceived += 1;
    this.markAlive();
  }

  /** Fixed-window counter per connection (same idea as the HTTP rate limiter). */
  checkRateLimit(): RateLimitDecision {
    const now = this.now();
    const { maxMessages, windowMs } = this.limits.rateLimit;
    if (now - this.windowStartedAt >= windowMs) {
      this.windowStartedAt = now;
      this.windowCount = 0;
      this.windowNotified = false;
    }

    this.windowCount += 1;
    if (this.windowCount <= maxMessages) return { allowed: true };

    this.messagesRejected += 1;
    const notify = !this.windowNotified;
    this.windowNotified = true;
    return {
      allowed: false,
      retryAfterMs: Math.max(0, this.windowStartedAt + windowMs - now),
      notify,
      abusive: this.windowCount > maxMessages * 2,
    };
  }

  /** Returns true when the violation limit is reached and the connection should be closed. */
  recordViolation(): boolean {
    this.protocolViolations += 1;
    return this.protocolViolations >= MAX_PROTOCOL_VIOLATIONS;
  }

  send(message: ServerMessage, options: SendOptions = {}): boolean {
    return this.sendText(JSON.stringify(message), options);
  }

  /**
   * Backpressure: `bufferedAmount` is data accepted by send() but not yet handed to
   * the network, i.e. the client (or its network) is not keeping up. Past the limit:
   * droppable messages are skipped, anything else closes the connection with 1013.
   */
  sendText(text: string, { droppable = false }: SendOptions = {}): boolean {
    if (!this.isOpen) return false;
    if (this.socket.bufferedAmount >= this.limits.maxBufferedBytes) {
      if (droppable) {
        this.messagesDropped += 1;
        return false;
      }
      this.close(CLOSE_CODES.TRY_AGAIN_LATER, "Client is not reading fast enough");
      return false;
    }
    this.socket.send(text);
    this.messagesSent += 1;
    return true;
  }

  close(code: CloseCode, reason: string): void {
    if (this.isOpen) this.socket.close(code, reason);
  }

  /** Drops the TCP connection without a close handshake (for unresponsive peers). */
  terminate(): void {
    this.socket.terminate();
  }

  ping(): void {
    if (this.isOpen) this.socket.ping();
  }

  /** Called by the server when the socket's "close" event fires. */
  markClosed(): void {
    this.resolveClosed();
  }

  summary(): ConnectionSummary {
    const audio = this.audio.stats;
    return {
      connectionId: this.id,
      requestId: this.requestId,
      userId: this.user.id,
      roles: this.user.roles,
      connectedAt: this.connectedAt.toISOString(),
      lastSeenAt: this.lastSeenAt.toISOString(),
      messagesReceived: this.messagesReceived,
      messagesSent: this.messagesSent,
      messagesDropped: this.messagesDropped,
      messagesRejected: this.messagesRejected,
      protocolViolations: this.protocolViolations,
      bufferedBytes: this.socket.bufferedAmount,
      channels: [...this.channels],
      audio: { framesReceived: audio.framesReceived, missingFrames: audio.missingFrames, duplicates: audio.duplicates },
    };
  }
}
