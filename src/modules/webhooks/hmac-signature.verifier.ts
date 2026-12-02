import { createHmac, timingSafeEqual } from "node:crypto";

import type { SignatureVerificationResult, WebhookRequest, WebhookSignatureVerifier } from "./webhook.types.js";

export const SIGNATURE_HEADER = "x-webhook-signature";
export const TIMESTAMP_HEADER = "x-webhook-timestamp";
const SIGNATURE_VERSION = "v1";

/** Signatures older than this are rejected, which stops replay of captured requests. */
export const DEFAULT_TOLERANCE_SECONDS = 300;

/** Computes the signature a sender must put in X-Webhook-Signature: "v1=<hex>". */
export function signWebhookPayload(secret: string, timestampSeconds: number, rawBody: Buffer | string): string {
  const digest = createHmac("sha256", secret)
    .update(`${timestampSeconds}.`)
    .update(rawBody)
    .digest("hex");
  return `${SIGNATURE_VERSION}=${digest}`;
}

function singleHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * GENERIC HMAC-SHA256 webhook verification, for senders we control (internal
 * services, test tools). This is a real, secure scheme, but it is OUR scheme:
 * it does NOT verify Twilio signatures, which use a different algorithm.
 *
 *   X-Webhook-Timestamp: <unix seconds>
 *   X-Webhook-Signature: v1=<hex(HMAC_SHA256(secret, "<timestamp>.<raw body>"))>
 */
export class HmacSha256SignatureVerifier implements WebhookSignatureVerifier {
  readonly scheme = "hmac-sha256-v1";
  private readonly secret: string;
  private readonly toleranceSeconds: number;
  private readonly nowSeconds: () => number;

  constructor(secret: string, { toleranceSeconds = DEFAULT_TOLERANCE_SECONDS, nowSeconds = () => Math.floor(Date.now() / 1000) } = {}) {
    this.secret = secret;
    this.toleranceSeconds = toleranceSeconds;
    this.nowSeconds = nowSeconds;
  }

  verify(request: WebhookRequest): SignatureVerificationResult {
    const signature = singleHeader(request.headers[SIGNATURE_HEADER]);
    const timestampHeader = singleHeader(request.headers[TIMESTAMP_HEADER]);
    if (signature === undefined || timestampHeader === undefined) {
      return { valid: false, reason: "missing signature or timestamp header" };
    }

    const timestamp = Number(timestampHeader);
    if (!Number.isInteger(timestamp)) {
      return { valid: false, reason: "timestamp is not an integer" };
    }
    if (Math.abs(this.nowSeconds() - timestamp) > this.toleranceSeconds) {
      return { valid: false, reason: "timestamp outside the allowed tolerance (possible replay)" };
    }

    const expected = Buffer.from(signWebhookPayload(this.secret, timestamp, request.rawBody));
    const received = Buffer.from(signature);
    // timingSafeEqual takes the same time whether the first or last byte differs, so an
    // attacker can't guess the signature byte-by-byte by measuring response times.
    if (expected.length !== received.length || !timingSafeEqual(expected, received)) {
      return { valid: false, reason: "signature mismatch" };
    }
    return { valid: true };
  }
}
