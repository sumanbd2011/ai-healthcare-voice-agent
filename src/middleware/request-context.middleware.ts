import { randomUUID } from "node:crypto";

import type { RequestHandler } from "express";

import { runWithRequestContext } from "../utils/request-context.js";

export const REQUEST_ID_HEADER = "X-Request-Id";

/** Accept a caller's ID only if it is short and safe to log (no spaces, quotes or control chars). */
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{8,128}$/;

/** Reuses a well-formed incoming ID, otherwise creates one. Shared with WebSocket upgrades. */
export function resolveRequestId(incoming: string | undefined): string {
  return incoming !== undefined && SAFE_REQUEST_ID.test(incoming) ? incoming : randomUUID();
}

/**
 * First middleware in the chain. It:
 *  1. reuses the caller's X-Request-Id (so one ID can follow a call across services),
 *     or generates a new UUID,
 *  2. echoes it in the response header,
 *  3. records the start time (request timing),
 *  4. runs the rest of the request inside an AsyncLocalStorage context.
 */
export const requestContext: RequestHandler = (req, res, next) => {
  const requestId = resolveRequestId(req.get(REQUEST_ID_HEADER));

  res.setHeader(REQUEST_ID_HEADER, requestId);
  runWithRequestContext({ requestId, startedAt: performance.now() }, () => next());
};
