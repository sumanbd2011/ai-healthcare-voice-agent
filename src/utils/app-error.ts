import { ERROR_CODES, type ErrorCode } from "../constants/error-codes.js";
import { HTTP_STATUS, type HttpStatusCode } from "../constants/http-status.js";
import type { ErrorDetails } from "../types/api-response.types.js";

export interface AppErrorOptions {
  message: string;
  statusCode: HttpStatusCode;
  code: ErrorCode;
  details?: ErrorDetails;
  /**
   * `true`  = an expected failure (bad input, missing record). Its message is safe to show clients.
   * `false` = a bug or unknown failure. Clients get a generic message instead.
   */
  isOperational?: boolean;
  /** Extra response headers, e.g. Retry-After (429), Allow (405), WWW-Authenticate (401). */
  headers?: Readonly<Record<string, string>>;
  cause?: unknown;
}

/**
 * The single error type the API knows how to turn into an HTTP response.
 * Throw it (or call `next(error)`) anywhere; the central error middleware does the rest.
 */
export class AppError extends Error {
  override readonly name = "AppError";
  readonly statusCode: HttpStatusCode;
  readonly code: ErrorCode;
  readonly details: ErrorDetails | undefined;
  readonly isOperational: boolean;
  readonly headers: Readonly<Record<string, string>> | undefined;

  constructor({ message, statusCode, code, details, isOperational = true, headers, cause }: AppErrorOptions) {
    super(message, cause === undefined ? undefined : { cause });
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.isOperational = isOperational;
    this.headers = headers;
  }

  static methodNotAllowed(method: string, allowedMethods: readonly string[]): AppError {
    return new AppError({
      message: `Method ${method} is not allowed on this resource`,
      statusCode: HTTP_STATUS.METHOD_NOT_ALLOWED,
      code: ERROR_CODES.METHOD_NOT_ALLOWED,
      details: { allowedMethods },
      headers: { Allow: allowedMethods.join(", ") },
    });
  }

  static unsupportedMediaType(message: string): AppError {
    return new AppError({
      message,
      statusCode: HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE,
      code: ERROR_CODES.UNSUPPORTED_MEDIA_TYPE,
    });
  }

  static tooManyRequests(retryAfterSeconds: number): AppError {
    return new AppError({
      message: "Too many requests. Please slow down and retry later.",
      statusCode: HTTP_STATUS.TOO_MANY_REQUESTS,
      code: ERROR_CODES.TOO_MANY_REQUESTS,
      details: { retryAfterSeconds },
      headers: { "Retry-After": String(retryAfterSeconds) },
    });
  }

  static badRequest(message: string, details?: ErrorDetails): AppError {
    return new AppError({ message, statusCode: HTTP_STATUS.BAD_REQUEST, code: ERROR_CODES.BAD_REQUEST, details });
  }

  static validation(message: string, details?: ErrorDetails): AppError {
    return new AppError({
      message,
      statusCode: HTTP_STATUS.UNPROCESSABLE_ENTITY,
      code: ERROR_CODES.VALIDATION_ERROR,
      details,
    });
  }

  static unauthorized(message = "Authentication required"): AppError {
    return new AppError({
      message,
      statusCode: HTTP_STATUS.UNAUTHORIZED,
      code: ERROR_CODES.UNAUTHORIZED,
      // RFC 9110: a 401 response must say which authentication scheme to use.
      headers: { "WWW-Authenticate": "Bearer" },
    });
  }

  static forbidden(message = "You do not have permission to perform this action", details?: ErrorDetails): AppError {
    return new AppError({ message, statusCode: HTTP_STATUS.FORBIDDEN, code: ERROR_CODES.FORBIDDEN, details });
  }

  static invalidSignature(): AppError {
    // Deliberately vague: telling an attacker WHY a signature failed helps them forge one.
    return new AppError({
      message: "Invalid webhook signature",
      statusCode: HTTP_STATUS.UNAUTHORIZED,
      code: ERROR_CODES.INVALID_SIGNATURE,
    });
  }

  static notFound(message = "Resource not found", code: ErrorCode = ERROR_CODES.NOT_FOUND): AppError {
    return new AppError({ message, statusCode: HTTP_STATUS.NOT_FOUND, code });
  }

  static conflict(message: string, details?: ErrorDetails, code: ErrorCode = ERROR_CODES.CONFLICT): AppError {
    return new AppError({ message, statusCode: HTTP_STATUS.CONFLICT, code, details });
  }

  /** 428: the client must send a precondition (If-Match) for this request. */
  static preconditionRequired(message: string): AppError {
    return new AppError({ message, statusCode: HTTP_STATUS.PRECONDITION_REQUIRED, code: ERROR_CODES.PRECONDITION_REQUIRED });
  }

  /** 412: an `If-Match` precondition failed (optimistic concurrency): the client must reload and retry. */
  static preconditionFailed(message = "The resource was changed by someone else. Reload it and try again."): AppError {
    return new AppError({
      message,
      statusCode: HTTP_STATUS.PRECONDITION_FAILED,
      code: ERROR_CODES.PRECONDITION_FAILED,
    });
  }

  /** 503: a dependency is down. `details` must be safe for clients (no hosts, no driver messages). */
  static serviceUnavailable(message: string, details?: ErrorDetails): AppError {
    return new AppError({
      message,
      statusCode: HTTP_STATUS.SERVICE_UNAVAILABLE,
      code: ERROR_CODES.SERVICE_UNAVAILABLE,
      details,
    });
  }

  static internal(cause?: unknown): AppError {
    return new AppError({
      message: "Something went wrong",
      statusCode: HTTP_STATUS.INTERNAL_SERVER_ERROR,
      code: ERROR_CODES.INTERNAL_SERVER_ERROR,
      isOperational: false,
      cause,
    });
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}
