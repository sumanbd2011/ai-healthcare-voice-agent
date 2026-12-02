/**
 * WebSocket close codes used by this server (RFC 6455 §7.4).
 * 1006 never appears here: it is not sent, it is what a peer *observes* when a
 * connection drops without a close frame (e.g. after `terminate()`).
 */
export const CLOSE_CODES = {
  /** Normal closure: the conversation is finished. */
  NORMAL: 1000,
  /** Going away: the server is shutting down (or a browser tab is closing). */
  GOING_AWAY: 1001,
  /** Policy violation: repeated protocol errors or message-rate abuse. */
  POLICY_VIOLATION: 1008,
  /** Message too big: larger than REALTIME_MAX_MESSAGE_BYTES (sent by `ws` itself). */
  MESSAGE_TOO_BIG: 1009,
  /** Internal error: a message handler failed unexpectedly. */
  INTERNAL_ERROR: 1011,
  /** Try again later: the client reads too slowly (backpressure); reconnect when ready. */
  TRY_AGAIN_LATER: 1013,
} as const;

export type CloseCode = (typeof CLOSE_CODES)[keyof typeof CLOSE_CODES];

/** Bumped when the message protocol changes incompatibly. Sent in the welcome message. */
export const REALTIME_PROTOCOL_VERSION = 1;

/** Invalid messages (bad JSON, bad schema, unknown type) tolerated before closing with 1008. */
export const MAX_PROTOCOL_VIOLATIONS = 5;

export const MAX_CHANNELS_PER_CONNECTION = 20;

/** Telephony audio (Twilio Media Streams): 8 kHz μ-law, one frame every 20 ms = 160 bytes. */
export const AUDIO_FRAME_DURATION_MS = 20;

/** An audio.ack with stream statistics is sent after every N received frames. */
export const AUDIO_ACK_INTERVAL_FRAMES = 10;

/** Base64 length limit for one audio chunk (8 KB of text ≈ 6 KB of audio, far above 160 bytes). */
export const MAX_AUDIO_CHUNK_BASE64_LENGTH = 8 * 1024;

/** How long graceful shutdown waits for clients to acknowledge the close before terminating them. */
export const REALTIME_SHUTDOWN_TIMEOUT_MS = 5_000;
