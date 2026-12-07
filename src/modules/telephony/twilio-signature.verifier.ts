import { readHeader } from "../../interfaces/auth.interface.js";
import type { SignatureVerificationResult, WebhookRequest, WebhookSignatureVerifier } from "../webhooks/webhook.types.js";
import { checkTwilioSignature, parseFormParams } from "./twilio-signature.js";

export const TWILIO_SIGNATURE_HEADER = "x-twilio-signature";

/**
 * The Twilio scheme behind the generic WebhookSignatureVerifier interface. `request.url` must be
 * the PUBLIC URL Twilio called (PUBLIC_BASE_URL + path + query), never one rebuilt from Host or
 * X-Forwarded-* headers: those are client-controlled.
 */
export class TwilioSignatureVerifier implements WebhookSignatureVerifier {
  readonly scheme = "twilio-hmac-sha1";
  private readonly authToken: string;

  constructor(authToken: string) {
    this.authToken = authToken;
  }

  verify(request: WebhookRequest): SignatureVerificationResult {
    const isForm = request.contentType?.toLowerCase().startsWith("application/x-www-form-urlencoded") === true;
    const params = isForm ? parseFormParams(request.rawBody) : [];
    const result = checkTwilioSignature(this.authToken, readHeader(request, TWILIO_SIGNATURE_HEADER), request.url, params);
    return result.valid ? { valid: true } : { valid: false, reason: result.reason };
  }
}
