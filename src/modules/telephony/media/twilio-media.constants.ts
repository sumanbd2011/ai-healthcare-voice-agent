/** A stream must send `start` within this time after the WebSocket opens, or it is closed (1008). */
export const MEDIA_START_TIMEOUT_MS = 10_000;

/**
 * Twilio sends a media frame every 20 ms for the whole call (silence too). No message at all for
 * this long means the peer is gone: the socket is terminated and the call's end recorded.
 */
export const MEDIA_IDLE_TIMEOUT_MS = 15_000;

/** Largest WebSocket message accepted (a media message is ~400 bytes). `ws` closes bigger ones with 1009. */
export const MEDIA_MAX_MESSAGE_BYTES = 64 * 1024;

/** Outbound backpressure: above this many unsent bytes, audio frames to Twilio are skipped. */
export const MEDIA_MAX_BUFFERED_BYTES = 256 * 1024;

/** Invalid messages tolerated before closing with 1008 (same rule as the realtime server). */
export const MEDIA_MAX_PROTOCOL_VIOLATIONS = 5;

/**
 * How long the end of a stream waits for its audio consumers (speech-to-text finishing the last
 * utterance and storing it) before the call's end is recorded. Below the 10 s shutdown limit.
 */
export const MEDIA_HANDLER_END_TIMEOUT_MS = 8_000;

/** How long graceful shutdown waits for streams to close before terminating them. */
export const MEDIA_SHUTDOWN_TIMEOUT_MS = 5_000;
