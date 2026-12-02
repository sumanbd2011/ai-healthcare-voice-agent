import type { ErrorRequestHandler } from "express";

import { config } from "../config/index.js";
import { ERROR_CODES, type ErrorCode } from "../constants/error-codes.js";
import { HTTP_STATUS, isHttpStatusCode } from "../constants/http-status.js";
import type { AppConfig } from "../interfaces/app-config.interface.js";
import { buildErrorResponse } from "../utils/api-response.js";
import { AppError, isAppError } from "../utils/app-error.js";
import { logger } from "../utils/logger.js";
import { getRequestContext } from "../utils/request-context.js";

/** Shape of errors raised by Express's body parsers (they use the `http-errors` package). */
interface HttpLikeError {
  status: number;
  expose?: boolean;
  type?: string;
  message: string;
}

function isHttpLikeError(error: unknown): error is HttpLikeError {
  return (
    error instanceof Error &&
    "status" in error &&
    typeof error.status === "number"
  );
}

const BODY_PARSER_ERROR_CODES: Partial<Record<string, ErrorCode>> = {
  "entity.parse.failed": ERROR_CODES.INVALID_JSON,
  "entity.too.large": ERROR_CODES.PAYLOAD_TOO_LARGE,
  "encoding.unsupported": ERROR_CODES.UNSUPPORTED_MEDIA_TYPE,
  "charset.unsupported": ERROR_CODES.UNSUPPORTED_MEDIA_TYPE,
};

/** Converts anything that was thrown into an AppError, so the rest of the handler has one type to deal with. */
export function normalizeError(error: unknown): AppError {
  if (isAppError(error)) return error;

  // Client errors from Express internals (malformed JSON, oversized body, ...).
  if (isHttpLikeError(error) && error.status >= 400 && error.status < 500 && error.expose !== false) {
    const statusCode = isHttpStatusCode(error.status) ? error.status : HTTP_STATUS.BAD_REQUEST;
    const code =
      (error.type === undefined ? undefined : BODY_PARSER_ERROR_CODES[error.type]) ??
      ERROR_CODES.BAD_REQUEST;
    const message = code === ERROR_CODES.INVALID_JSON ? "Request body contains invalid JSON" : error.message;
    return new AppError({ message, statusCode, code, cause: error });
  }

  // Anything else is unexpected: hide the original message from the client.
  return AppError.internal(error);
}

/**
 * Centralized error middleware. Express recognises it as an error handler because it
 * declares four parameters, so `next` must stay in the signature.
 */
export function createErrorHandler(appConfig: Pick<AppConfig, "isProduction"> = config): ErrorRequestHandler {
  return (error: unknown, req, res, next) => {
    // If streaming already started we can't send a JSON body; let Express close the connection.
    if (res.headersSent) {
      next(error);
      return;
    }

    const appError = normalizeError(error);
    const original = error instanceof Error ? error : new Error(String(error));
    const logMeta = {
      method: req.method,
      path: req.path,
      statusCode: appError.statusCode,
      code: appError.code,
    };

    const isServerError = appError.statusCode >= 500;

    if (isServerError) {
      logger.error(original.message, { ...logMeta, stack: original.stack });
    } else {
      logger.warn(appError.message, logMeta);
    }

    // Stack traces help debug server errors locally but reveal internals,
    // so they are never sent in production (and are just noise for 4xx errors).
    const includeStack = isServerError && !appConfig.isProduction;

    // Lets a client quote the ID to support, who can then find the matching log lines.
    const requestId = getRequestContext()?.requestId;

    for (const [name, value] of Object.entries(appError.headers ?? {})) {
      res.setHeader(name, value);
    }

    res.status(appError.statusCode).json(
      buildErrorResponse(appError.message, {
        code: appError.code,
        ...(appError.details ? { details: appError.details } : {}),
        ...(requestId === undefined ? {} : { requestId }),
        ...(includeStack ? { stack: original.stack } : {}),
      }),
    );
  };
}
