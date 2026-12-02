import type { AppConfig } from "../../interfaces/app-config.interface.js";
import { toValidationIssues } from "../../middleware/validate-request.middleware.js";
import { AppError } from "../../utils/app-error.js";
import { ERROR_CODES } from "../../constants/error-codes.js";
import { HTTP_STATUS } from "../../constants/http-status.js";
import { HmacSha256SignatureVerifier } from "./hmac-signature.verifier.js";
import { internalWebhookEventSchema } from "./webhook.schemas.js";
import type { WebhookEvent, WebhookProvider, WebhookRequest, WebhookSignatureVerifier } from "./webhook.types.js";

export type WebhookProviderRegistry = ReadonlyMap<string, WebhookProvider>;

function parseJsonBody(request: WebhookRequest): unknown {
  if (request.contentType?.toLowerCase().startsWith("application/json") !== true) {
    throw AppError.unsupportedMediaType("Webhook Content-Type must be application/json");
  }
  try {
    return JSON.parse(request.rawBody.toString("utf8"));
  } catch {
    throw new AppError({
      message: "Webhook body contains invalid JSON",
      statusCode: HTTP_STATUS.BAD_REQUEST,
      code: ERROR_CODES.INVALID_JSON,
    });
  }
}

/**
 * Generic provider for senders we control. Verified with our HMAC scheme, JSON envelope.
 * A future `TwilioWebhookProvider` will pair a Twilio verifier with a parser for
 * Twilio's form-encoded parameters (CallSid, CallStatus, ...).
 */
export function createInternalWebhookProvider(verifier: WebhookSignatureVerifier): WebhookProvider {
  return {
    name: "internal",
    verifier,
    parseEvent(request: WebhookRequest): WebhookEvent {
      const result = internalWebhookEventSchema.safeParse(parseJsonBody(request));
      if (!result.success) {
        throw AppError.validation("Webhook payload validation failed", {
          issues: toValidationIssues("body", result.error),
        });
      }
      return result.data;
    },
  };
}

/**
 * Builds the providers enabled by configuration. Fail closed: without a signing
 * secret, the internal provider is simply not registered (→ 404 for that provider).
 */
export function createWebhookProviders(appConfig: AppConfig): WebhookProviderRegistry {
  const providers = new Map<string, WebhookProvider>();
  if (appConfig.webhooks.signingSecret !== null) {
    const provider = createInternalWebhookProvider(new HmacSha256SignatureVerifier(appConfig.webhooks.signingSecret));
    providers.set(provider.name, provider);
  }
  return providers;
}
