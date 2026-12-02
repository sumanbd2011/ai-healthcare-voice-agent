import type { RequestHandler } from "express";

import { logger } from "../utils/logger.js";
import { roundMs } from "../utils/timing.js";

/**
 * Logs one line per request: method, path, status and duration. Requests the
 * client abandoned before the response was sent are logged as warnings.
 * Deliberately excludes query strings, headers and bodies, which may contain
 * credentials or patient information.
 */
export const requestLogger: RequestHandler = (req, res, next) => {
  const startedAt = process.hrtime.bigint();

  // "close" fires for every request; "finish" would never fire for an aborted one.
  res.on("close", () => {
    const durationMs = roundMs(Number(process.hrtime.bigint() - startedAt) / 1_000_000);
    const path = req.originalUrl.split("?")[0];

    if (res.writableFinished) {
      logger.info(`${req.method} ${path}`, { statusCode: res.statusCode, durationMs });
    } else {
      logger.warn(`${req.method} ${path} aborted by client before the response was sent`, { durationMs });
    }
  });

  next();
};
