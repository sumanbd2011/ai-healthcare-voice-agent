import type { RequestHandler } from "express";

import { ERROR_CODES } from "../constants/error-codes.js";
import { AppError } from "../utils/app-error.js";

/**
 * Registered after all routes: if a request reaches it, nothing matched.
 * It doesn't respond itself — it forwards an AppError so the response format
 * is produced in exactly one place (the error handler).
 */
export const notFoundHandler: RequestHandler = (req, _res, next) => {
  // req.path excludes the query string, which could contain sensitive data.
  next(AppError.notFound(`Route ${req.method} ${req.path} not found`, ERROR_CODES.ROUTE_NOT_FOUND));
};
