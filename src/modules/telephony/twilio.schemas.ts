import { z } from "zod";

/**
 * Twilio voice webhook parameters (https://www.twilio.com/docs/voice/twiml#request-parameters).
 * Only what we use is validated; Twilio adds fields over time, so unknown ones are kept.
 */

/** Call statuses Twilio reports (the TwiML docs list "initiated" too; the Call resource docs don't). */
export const TWILIO_CALL_STATUSES = ["queued", "initiated", "ringing", "in-progress", "completed", "busy", "failed", "no-answer", "canceled"] as const;
export type TwilioCallStatus = (typeof TWILIO_CALL_STATUSES)[number];

export const TWILIO_DIRECTIONS = ["inbound", "outbound-api", "outbound-dial"] as const;

export const callSidSchema = z.string().regex(/^CA[0-9a-f]{32}$/, 'Expected "CA" + 32 hex characters');
export const accountSidSchema = z.string().regex(/^AC[0-9a-f]{32}$/, 'Expected "AC" + 32 hex characters');
/** E.164 when possible; "client:alice" for browser calls; blocked caller IDs look like "+266696687". */
const partySchema = z.string().max(64);

export const twilioVoiceParamsSchema = z.looseObject({
  AccountSid: accountSidSchema,
  CallSid: callSidSchema,
  CallStatus: z.enum(TWILIO_CALL_STATUSES),
  Direction: z.enum(TWILIO_DIRECTIONS),
  From: partySchema,
  // A browser call (Voice JS SDK → our TwiML App) may arrive without "To"; a phone call always has it.
  To: partySchema.default(""),
});
export type TwilioVoiceParams = z.output<typeof twilioVoiceParamsSchema>;

export const twilioStatusParamsSchema = twilioVoiceParamsSchema.extend({
  /** Seconds, on the final callback of a completed call. */
  CallDuration: z.string().regex(/^\d{1,7}$/).optional(),
});
export type TwilioStatusParams = z.output<typeof twilioStatusParamsSchema>;
