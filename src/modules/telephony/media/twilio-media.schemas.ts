import { z } from "zod";

import { accountSidSchema, callSidSchema } from "../twilio.schemas.js";

/**
 * The messages Twilio sends over a Media Stream WebSocket, as documented at
 * https://www.twilio.com/docs/voice/media-streams/websocket-messages. Objects are "loose"
 * (unknown fields allowed): Twilio may add fields, and that must not break a live call.
 * Numbers arrive as strings ("sequenceNumber": "2").
 */

/** Twilio's payloads are 160 bytes (20 ms) ≈ 216 Base64 characters; this leaves generous room. */
export const MAX_MEDIA_PAYLOAD_BASE64_LENGTH = 8 * 1024;

export const streamSidSchema = z.string().regex(/^MZ[0-9a-f]{32}$/, "a Twilio StreamSid (MZ + 32 hex)");
const numericString = z.string().regex(/^\d{1,12}$/, "a decimal number as a string");
const trackSchema = z.enum(["inbound", "outbound"]);

export const connectedEventSchema = z.looseObject({
  event: z.literal("connected"),
  protocol: z.string().max(32),
  version: z.string().max(32),
});

export const startEventSchema = z.looseObject({
  event: z.literal("start"),
  sequenceNumber: numericString,
  streamSid: streamSidSchema,
  start: z.looseObject({
    accountSid: accountSidSchema,
    streamSid: streamSidSchema,
    callSid: callSidSchema,
    tracks: z.array(trackSchema).min(1).max(2),
    mediaFormat: z.looseObject({
      encoding: z.literal("audio/x-mulaw"),
      sampleRate: z.literal(8000),
      channels: z.literal(1),
    }),
    customParameters: z.record(z.string().max(64), z.string().max(512)).default({}),
  }),
});

export const mediaEventSchema = z.looseObject({
  event: z.literal("media"),
  sequenceNumber: numericString,
  streamSid: streamSidSchema,
  media: z.looseObject({
    track: trackSchema,
    chunk: numericString,
    /** Milliseconds since the stream started. */
    timestamp: numericString,
    payload: z.base64().max(MAX_MEDIA_PAYLOAD_BASE64_LENGTH),
  }),
});

export const markEventSchema = z.looseObject({
  event: z.literal("mark"),
  sequenceNumber: numericString,
  streamSid: streamSidSchema,
  mark: z.looseObject({ name: z.string().max(256) }),
});

export const dtmfEventSchema = z.looseObject({
  event: z.literal("dtmf"),
  sequenceNumber: numericString,
  streamSid: streamSidSchema,
  /** Twilio documents `"track": "inbound_track"` here (not "inbound" as for media). */
  dtmf: z.looseObject({ track: z.string().max(32), digit: z.string().regex(/^[0-9*#A-D]$/) }),
});

export const stopEventSchema = z.looseObject({
  event: z.literal("stop"),
  sequenceNumber: numericString,
  streamSid: streamSidSchema,
  stop: z.looseObject({ accountSid: accountSidSchema, callSid: callSidSchema }),
});

export const twilioMediaEventSchema = z.discriminatedUnion("event", [
  connectedEventSchema,
  startEventSchema,
  mediaEventSchema,
  markEventSchema,
  dtmfEventSchema,
  stopEventSchema,
]);

export const TWILIO_MEDIA_EVENTS = ["connected", "start", "media", "mark", "dtmf", "stop"] as const;

export type TwilioMediaEvent = z.output<typeof twilioMediaEventSchema>;
export type StartEvent = z.output<typeof startEventSchema>;
export type MediaEvent = z.output<typeof mediaEventSchema>;

/** What WE send to Twilio (bidirectional stream): audio to play, a marker, or "stop playing". */
export type TwilioOutboundMessage =
  | { event: "media"; streamSid: string; media: { payload: string } }
  | { event: "mark"; streamSid: string; mark: { name: string } }
  | { event: "clear"; streamSid: string };

/** Reads only the event name: lets unknown (future) events be ignored instead of rejected. */
export const eventNameSchema = z.looseObject({ event: z.string().max(32) });
