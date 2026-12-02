import type { RequestHandler } from "express";

import type { AuthProvider, Role } from "../interfaces/auth.interface.js";
import { AppError } from "../utils/app-error.js";
import { logger } from "../utils/logger.js";

/**
 * AUTHENTICATION: "Who are you?"
 * Asks the configured provider to identify the caller. No identity → 401.
 * On success, `req.auth` holds the user for the rest of the request.
 */
export function createAuthenticate(provider: AuthProvider): RequestHandler {
  return async (req, _res, next) => {
    const user = await provider.authenticate(req);
    if (user === null) {
      throw AppError.unauthorized();
    }
    req.auth = user;
    next();
  };
}

/**
 * AUTHORIZATION: "Are you allowed to do this?"
 * Role-based access control: the user needs at least one of `allowedRoles`, otherwise 403.
 * Must run after `authenticate`. Finer rules (e.g. "a doctor may edit only their own
 * profile") belong in the service, where the resource is known.
 */
export function authorize(...allowedRoles: readonly Role[]): RequestHandler {
  return (req, _res, next) => {
    const user = req.auth;
    if (user === undefined) {
      throw AppError.unauthorized();
    }
    if (!user.roles.some((role) => allowedRoles.includes(role))) {
      logger.warn("Authorization denied", {
        userId: user.id,
        roles: user.roles,
        requiredAnyOf: allowedRoles,
        method: req.method,
        path: req.baseUrl + req.path,
      });
      throw AppError.forbidden();
    }
    next();
  };
}
