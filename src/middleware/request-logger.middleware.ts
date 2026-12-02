import type { RequestHandler } from "express";

import { getRequestContext } from "../utils/request-context.js";
import { logger } from "../utils/logger.js";
import { roundMs } from "../utils/timing.js";

/**
 * Logs one line per request: request ID, method, path, status and duration. Requests
 * the client abandoned before the response was sent are logged as warnings.
 * Deliberately excludes query strings, headers and bodies, which may contain
 * credentials or patient information.
 *
 * Timing starts in `requestContext` (the first middleware), so the duration covers
 * the whole pipeline, including security middleware and body parsing.
 */
export const requestLogger: RequestHandler = (req, res, next) => {
  // Captured now: the "close" event may fire outside this request's async context.
  const context = getRequestContext();
  const startedAt = context?.startedAt ?? performance.now();

  res.on("close", () => {
    const durationMs = roundMs(performance.now() - startedAt);
    const path = req.originalUrl.split("?")[0];
    const requestId = context?.requestId;

    if (res.writableFinished) {
      logger.info(`${req.method} ${path}`, { requestId, statusCode: res.statusCode, durationMs });
    } else {
      logger.warn(`${req.method} ${path} aborted by client before the response was sent`, { requestId, durationMs });
    }
  });

  next();
};
