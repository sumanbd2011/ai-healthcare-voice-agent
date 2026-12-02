import { ERROR_CODES } from "../../constants/error-codes.js";
import { HTTP_STATUS } from "../../constants/http-status.js";
import type { IdempotencyStore } from "../../interfaces/idempotency.interface.js";
import { AppError } from "../../utils/app-error.js";
import { getErrorMessage } from "../../utils/error-message.js";
import { logger } from "../../utils/logger.js";
import type { WebhookHandlerRegistry } from "./webhook-handlers.js";
import type { WebhookProviderRegistry } from "./webhook-providers.js";
import type { WebhookRequest, WebhookResult } from "./webhook.types.js";

/**
 * The webhook pipeline, independent of Express:
 *
 *   1. find provider          → 404 if unknown or disabled
 *   2. verify signature       → 401 (before touching the payload at all)
 *   3. parse + validate event → 400 / 415 / 422
 *   4. claim idempotency key  → duplicate: 200 "duplicate"; in progress: 409 (sender retries later)
 *   5. dispatch to handler    → unknown type: 200 "ignored"; handler error: release key, 500
 *   6. mark completed         → 200 "processed"
 */
export class WebhookService {
  private readonly providers: WebhookProviderRegistry;
  private readonly handlers: WebhookHandlerRegistry;
  private readonly idempotency: IdempotencyStore;

  constructor(providers: WebhookProviderRegistry, handlers: WebhookHandlerRegistry, idempotency: IdempotencyStore) {
    this.providers = providers;
    this.handlers = handlers;
    this.idempotency = idempotency;
  }

  async process(request: WebhookRequest): Promise<WebhookResult> {
    const provider = this.providers.get(request.provider);
    if (provider === undefined) {
      throw AppError.notFound(`Unknown or disabled webhook provider "${request.provider}"`);
    }

    const verification = await provider.verifier.verify(request);
    if (!verification.valid) {
      // The reason is logged for operators but never returned to the sender.
      logger.warn("Webhook signature rejected", {
        provider: provider.name,
        scheme: provider.verifier.scheme,
        reason: verification.reason,
      });
      throw AppError.invalidSignature();
    }

    const event = provider.parseEvent(request);
    const result = (status: WebhookResult["status"]): WebhookResult => ({
      provider: provider.name,
      eventId: event.id,
      eventType: event.type,
      status,
    });
    const logMeta = { provider: provider.name, eventId: event.id, eventType: event.type };

    const key = `${provider.name}:${event.id}`;
    const claim = await this.idempotency.begin(key);
    if (!claim.acquired) {
      if (claim.record.state === "completed") {
        logger.info("Duplicate webhook event ignored", { ...logMeta, firstOutcome: claim.record.outcome });
        return result("duplicate");
      }
      // Another delivery of this event is being processed right now. Answering 2xx would
      // lose the event if that attempt fails, so ask the sender to retry later instead.
      throw new AppError({
        message: "This event is already being processed; retry later",
        statusCode: HTTP_STATUS.CONFLICT,
        code: ERROR_CODES.WEBHOOK_EVENT_IN_PROGRESS,
        headers: { "Retry-After": "5" },
      });
    }

    const handler = this.handlers.get(event.type);
    if (handler === undefined) {
      // Acknowledge, otherwise the sender would retry an event we will never handle.
      await this.idempotency.complete(key, "ignored");
      logger.warn("No handler registered for webhook event type", logMeta);
      return result("ignored");
    }

    try {
      await handler(event);
    } catch (error: unknown) {
      await this.idempotency.release(key); // let the sender's retry process it again
      logger.error("Webhook handler failed; event released for retry", { ...logMeta, error: getErrorMessage(error) });
      throw error;
    }

    await this.idempotency.complete(key, "processed");
    logger.info("Webhook event processed", logMeta);
    return result("processed");
  }
}
