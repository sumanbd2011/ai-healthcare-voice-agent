import type { RequestHandler } from "express";

import { AppError } from "../utils/app-error.js";

const METHODS_WITH_BODY = new Set(["POST", "PUT", "PATCH"]);

/**
 * Rejects POST/PUT/PATCH requests that aren't JSON with 415 Unsupported Media Type.
 * Without this, a form-encoded or text body would silently fail validation with a
 * confusing "expected object" message.
 */
export const requireJsonBody: RequestHandler = (req, _res, next) => {
  if (METHODS_WITH_BODY.has(req.method) && !req.is("application/json")) {
    throw AppError.unsupportedMediaType("Content-Type must be application/json");
  }
  next();
};

/**
 * Registered with `router.route(path).all(...)` after the supported methods.
 * The path exists but not for this method: 405 Method Not Allowed + an Allow header,
 * which is more accurate than 404.
 */
export function methodNotAllowed(allowedMethods: readonly string[]): RequestHandler {
  return (req) => {
    throw AppError.methodNotAllowed(req.method, allowedMethods);
  };
}
