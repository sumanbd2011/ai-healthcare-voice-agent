import { logger } from "../../utils/logger.js";
import type { WebhookEventHandler } from "./webhook.types.js";

export type WebhookHandlerRegistry = ReadonlyMap<string, WebhookEventHandler>;

/**
 * Event type → handler. Handlers must be safe to retry (if one throws, the event is
 * released and the sender's retry runs it again) and must never log event payloads,
 * which may contain patient information.
 *
 * These are placeholders: real handlers (update call state, notify staff, ...)
 * arrive with the Twilio and appointment features.
 */
export function createDefaultWebhookHandlers(): WebhookHandlerRegistry {
  return new Map<string, WebhookEventHandler>([
    ["test.ping", async (event) => logger.info("Webhook ping received", { eventId: event.id })],
    ["call.started", async (event) => logger.info("Call started (simulated handler)", { eventId: event.id })],
    ["call.completed", async (event) => logger.info("Call completed (simulated handler)", { eventId: event.id })],
  ]);
}
