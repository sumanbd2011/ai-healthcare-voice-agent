/**
 * Machine-readable error codes returned in `error.code`.
 * Clients should branch on these codes, never on the human-readable message.
 */
export const ERROR_CODES = {
  BAD_REQUEST: "BAD_REQUEST",
  VALIDATION_ERROR: "VALIDATION_ERROR",
  INVALID_JSON: "INVALID_JSON",
  UNAUTHORIZED: "UNAUTHORIZED",
  FORBIDDEN: "FORBIDDEN",
  NOT_FOUND: "NOT_FOUND",
  ROUTE_NOT_FOUND: "ROUTE_NOT_FOUND",
  METHOD_NOT_ALLOWED: "METHOD_NOT_ALLOWED",
  CONFLICT: "CONFLICT",
  PRECONDITION_FAILED: "PRECONDITION_FAILED",
  /** 428: the request must be conditional (e.g. If-Match is required to reschedule). */
  PRECONDITION_REQUIRED: "PRECONDITION_REQUIRED",
  /** 409: the appointment slot is taken, in time-off, or overlaps another booking. */
  SLOT_UNAVAILABLE: "SLOT_UNAVAILABLE",
  /** 422: an Idempotency-Key was reused with a different request body. */
  IDEMPOTENCY_KEY_REUSED: "IDEMPOTENCY_KEY_REUSED",
  INVALID_SIGNATURE: "INVALID_SIGNATURE",
  WEBHOOK_EVENT_IN_PROGRESS: "WEBHOOK_EVENT_IN_PROGRESS",
  PAYLOAD_TOO_LARGE: "PAYLOAD_TOO_LARGE",
  UNSUPPORTED_MEDIA_TYPE: "UNSUPPORTED_MEDIA_TYPE",
  TOO_MANY_REQUESTS: "TOO_MANY_REQUESTS",
  INTERNAL_SERVER_ERROR: "INTERNAL_SERVER_ERROR",
  SERVICE_UNAVAILABLE: "SERVICE_UNAVAILABLE",
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
