import express, { Router } from "express";

import { WEBHOOK_BODY_LIMIT } from "../../constants/app.js";
import { methodNotAllowed } from "../../middleware/http-semantics.middleware.js";
import { validateRequest } from "../../middleware/validate-request.middleware.js";
import { createWebhookController } from "./webhook.controller.js";
import type { WebhookService } from "./webhook.service.js";
import { webhookRequest } from "./webhook.schemas.js";

/**
 * /api/v1/webhooks/:provider
 *
 * Mounted in app.ts BEFORE the global JSON parser: signature verification needs the
 * exact raw bytes, which express.json() would discard. No user authentication: the
 * signature IS the authentication for machine-to-machine calls.
 */
export function createWebhookRouter(service: WebhookService): Router {
  const router = Router();
  const controller = createWebhookController(service);

  router
    .route("/:provider")
    .post(
      express.raw({ type: () => true, limit: WEBHOOK_BODY_LIMIT }),
      validateRequest(webhookRequest),
      controller.receive,
    )
    .all(methodNotAllowed(["POST"]));

  return router;
}
