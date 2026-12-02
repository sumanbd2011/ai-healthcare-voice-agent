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

  constructor({ message, statusCode, code, details, isOperational = true, cause }: AppErrorOptions) {
    super(message, cause === undefined ? undefined : { cause });
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.isOperational = isOperational;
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
    return new AppError({ message, statusCode: HTTP_STATUS.UNAUTHORIZED, code: ERROR_CODES.UNAUTHORIZED });
  }

  static forbidden(message = "You do not have permission to perform this action"): AppError {
    return new AppError({ message, statusCode: HTTP_STATUS.FORBIDDEN, code: ERROR_CODES.FORBIDDEN });
  }

  static notFound(message = "Resource not found", code: ErrorCode = ERROR_CODES.NOT_FOUND): AppError {
    return new AppError({ message, statusCode: HTTP_STATUS.NOT_FOUND, code });
  }

  static conflict(message: string, details?: ErrorDetails): AppError {
    return new AppError({ message, statusCode: HTTP_STATUS.CONFLICT, code: ERROR_CODES.CONFLICT, details });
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
