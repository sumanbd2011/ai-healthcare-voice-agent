/** Everything a verifier or parser may need, captured exactly as received. */
export interface WebhookRequest {
  provider: string;
  /** Exact bytes received. Signatures are computed over these, so they must not be re-serialized. */
  rawBody: Buffer;
  headers: Readonly<Record<string, string | string[] | undefined>>;
  /** Full URL as the sender called it (Twilio signs the URL, not just the body). */
  url: string;
  contentType: string | undefined;
}

export type SignatureVerificationResult = { valid: true } | { valid: false; reason: string };

/**
 * Proves a webhook really came from the claimed sender and wasn't modified.
 * Each provider has its OWN scheme, so each needs its own implementation:
 *
 *  - HmacSha256SignatureVerifier: our generic scheme (timestamp + HMAC of the raw body)
 *  - Twilio (future): HMAC-SHA1 of the full URL + sorted POST params, base64,
 *    compared with the X-Twilio-Signature header, using the account Auth Token.
 *    See docs/week-01-day-04.md. It is NOT interchangeable with the generic verifier.
 */
export interface WebhookSignatureVerifier {
  readonly scheme: string;
  verify(request: WebhookRequest): SignatureVerificationResult | Promise<SignatureVerificationResult>;
}

/** Provider-independent event shape that the rest of the app works with. */
export interface WebhookEvent {
  /** Provider's unique event/delivery ID. The idempotency key is built from it. */
  id: string;
  type: string;
  occurredAt: string;
  data: Record<string, unknown>;
}

export interface WebhookProvider {
  readonly name: string;
  readonly verifier: WebhookSignatureVerifier;
  /** Converts the provider's payload into a WebhookEvent. Throws a 4xx AppError if malformed. */
  parseEvent(request: WebhookRequest): WebhookEvent;
}

export type WebhookEventHandler = (event: WebhookEvent) => Promise<void>;

export type WebhookProcessingStatus = "processed" | "duplicate" | "ignored";

export interface WebhookResult {
  provider: string;
  eventId: string;
  eventType: string;
  status: WebhookProcessingStatus;
}
