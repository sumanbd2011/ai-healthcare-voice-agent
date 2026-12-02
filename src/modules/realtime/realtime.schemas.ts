import { z } from "zod";

import type { ErrorCode } from "../../constants/error-codes.js";
import type { Role } from "../../interfaces/auth.interface.js";
import { MAX_AUDIO_CHUNK_BASE64_LENGTH } from "./realtime.constants.js";

/**
 * Message protocol. Every message, in both directions, is one JSON text frame:
 *
 *   { "type": "<name>", "id": "<optional client correlation id>", "payload": { ... } }
 *
 * `type` selects the schema (a discriminated union); `id` is echoed back in replies
 * so a client can match a response (or an error) to the message that caused it.
 */

const messageId = z
  .string()
  .regex(/^[A-Za-z0-9_.:-]{1,64}$/, "id must be 1-64 letters, digits or _ . : -")
  .optional();

export const channelNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "channel must be 1-64 lowercase letters, digits, '.', '_' or '-'");

// ---------------------------------------------------------------------------
// Client → server
// ---------------------------------------------------------------------------

export const pingMessageSchema = z.strictObject({
  type: z.literal("ping"),
  id: messageId,
  payload: z.strictObject({ clientTime: z.number().optional() }).default({}),
});

export const echoMessageSchema = z.strictObject({
  type: z.literal("echo"),
  id: messageId,
  payload: z.strictObject({ text: z.string().max(1000) }),
});

export const subscribeMessageSchema = z.strictObject({
  type: z.literal("subscribe"),
  id: messageId,
  payload: z.strictObject({ channel: channelNameSchema }),
});

export const unsubscribeMessageSchema = z.strictObject({
  type: z.literal("unsubscribe"),
  id: messageId,
  payload: z.strictObject({ channel: channelNameSchema }),
});

/** Simulates a Twilio Media Streams "media" event: one base64 audio frame with a sequence number. */
export const audioFrameMessageSchema = z.strictObject({
  type: z.literal("audio.simulated"),
  id: messageId,
  payload: z.strictObject({
    sequence: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
    chunk: z.base64().min(1).max(MAX_AUDIO_CHUNK_BASE64_LENGTH),
  }),
});

/** Every message a client may send. Used for the ClientMessage type and documentation. */
export const clientMessageSchema = z.discriminatedUnion("type", [
  pingMessageSchema,
  echoMessageSchema,
  subscribeMessageSchema,
  unsubscribeMessageSchema,
  audioFrameMessageSchema,
]);

export type ClientMessage = z.output<typeof clientMessageSchema>;

/** Just enough structure to pick a handler; the handler's own schema does the full check. */
export const envelopeSchema = z.object({
  type: z.string().min(1).max(64),
  id: z.unknown().optional(),
});

// ---------------------------------------------------------------------------
// Server → client
// ---------------------------------------------------------------------------

export interface AudioStreamStats {
  framesReceived: number;
  bytesReceived: number;
  lastSequence: number | null;
  /** Sequence numbers skipped (missing frames), across all gaps. */
  missingFrames: number;
  gaps: number;
  duplicates: number;
  /** Frames that arrived after a later frame (out of order). */
  lateFrames: number;
  framesPerSecond: number;
  /** Smoothed deviation of inter-arrival time from the 20 ms frame interval. */
  jitterMs: number;
}

export interface WelcomePayload {
  connectionId: string;
  requestId: string;
  user: { id: string; roles: readonly Role[] };
  protocolVersion: number;
  heartbeatIntervalMs: number;
  limits: { maxMessageBytes: number; maxMessages: number; windowMs: number };
}

export interface ErrorPayload {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type ServerMessage =
  | { type: "welcome"; payload: WelcomePayload }
  | { type: "pong"; id?: string; payload: { serverTime: string; clientTime?: number } }
  | { type: "echo"; id?: string; payload: { text: string } }
  | { type: "subscribed"; id?: string; payload: { channel: string } }
  | { type: "unsubscribed"; id?: string; payload: { channel: string } }
  | { type: "channel.message"; payload: { channel: string; data: unknown; publishedAt: string } }
  | { type: "audio.ack"; id?: string; payload: AudioStreamStats }
  | { type: "error"; id?: string; payload: ErrorPayload };
