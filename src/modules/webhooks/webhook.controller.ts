import type { Request, Response } from "express";

import { getValidated } from "../../middleware/validate-request.middleware.js";
import { sendSuccess } from "../../utils/api-response.js";
import type { WebhookService } from "./webhook.service.js";
import { webhookRequest } from "./webhook.schemas.js";
import type { WebhookRequest } from "./webhook.types.js";

const MESSAGES = {
  processed: "Webhook processed",
  duplicate: "Duplicate webhook ignored",
  ignored: "Webhook acknowledged; no handler for this event type",
} as const;

export function createWebhookController(service: WebhookService) {
  return {
    /** POST /webhooks/:provider. The body arrives as raw bytes (express.raw) for signature checks. */
    async receive(req: Request, res: Response): Promise<void> {
      const { params } = getValidated(req, webhookRequest);

      const webhookRequestData: WebhookRequest = {
        provider: params.provider,
        rawBody: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
        headers: req.headers,
        // With TRUST_PROXY_HOPS set, protocol/host reflect what the sender actually called.
        url: `${req.protocol}://${req.get("host") ?? "localhost"}${req.originalUrl}`,
        contentType: req.get("content-type"),
      };

      const result = await service.process(webhookRequestData);
      sendSuccess(res, result, { message: MESSAGES[result.status] });
    },
  };
}
