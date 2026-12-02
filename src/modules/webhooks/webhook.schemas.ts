import { z } from "zod";

import type { RequestSchemas } from "../../middleware/validate-request.middleware.js";

export const webhookRequest = {
  params: z.object({
    provider: z
      .string()
      .regex(/^[a-z][a-z0-9-]{1,31}$/, "provider must be a lowercase identifier")
      .describe("Webhook provider name, e.g. internal (twilio in a later step)"),
  }),
} satisfies RequestSchemas;

/** Envelope for the generic `internal` provider. Twilio will get its own parser (form-encoded params). */
export const internalWebhookEventSchema = z
  .strictObject({
    id: z
      .string()
      .regex(/^[A-Za-z0-9_.:-]{1,128}$/, "id must be 1-128 letters, digits or _ . : -")
      .describe("Unique event ID. Re-sending the same ID is detected as a duplicate.")
      .meta({ example: "evt_01HZX3Y7K2" }),
    type: z
      .string()
      .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/, "type must be dot-separated lowercase words, e.g. call.started")
      .describe("Event type")
      .meta({ example: "call.started" }),
    occurredAt: z.iso.datetime().describe("When the event happened (ISO 8601)"),
    data: z.record(z.string(), z.unknown()).default({}).describe("Event-specific payload"),
  })
  .meta({ id: "InternalWebhookEvent" });

export const webhookResultSchema = z
  .object({
    provider: z.string(),
    eventId: z.string(),
    eventType: z.string(),
    status: z
      .enum(["processed", "duplicate", "ignored"])
      .describe("processed = handled now; duplicate = already handled earlier; ignored = no handler for this type"),
  })
  .meta({ id: "WebhookResult" });
