/**
 * HTTP status codes used by this API.
 *
 * `as const` freezes the literal values (200, 404, ...) into the type, so
 * `HttpStatusCode` becomes the union `200 | 201 | ... | 503` rather than `number`.
 */
export const HTTP_STATUS = {
  OK: 200,
  CREATED: 201,
  NO_CONTENT: 204,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  CONFLICT: 409,
  PRECONDITION_FAILED: 412,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  UNPROCESSABLE_ENTITY: 422,
  PRECONDITION_REQUIRED: 428,
  TOO_MANY_REQUESTS: 429,
  INTERNAL_SERVER_ERROR: 500,
  SERVICE_UNAVAILABLE: 503,
} as const;

export type HttpStatusCode = (typeof HTTP_STATUS)[keyof typeof HTTP_STATUS];

const KNOWN_STATUS_CODES: ReadonlySet<number> = new Set(Object.values(HTTP_STATUS));

/** Type guard: narrows an arbitrary number to a status code this API knows about. */
export function isHttpStatusCode(value: number): value is HttpStatusCode {
  return KNOWN_STATUS_CODES.has(value);
}
