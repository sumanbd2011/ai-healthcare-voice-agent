import { Router, type RequestHandler } from "express";

import { REALTIME_PATH } from "../../constants/app.js";
import { HTTP_STATUS } from "../../constants/http-status.js";
import type { AppConfig } from "../../interfaces/app-config.interface.js";
import { ROLES } from "../../interfaces/auth.interface.js";
import { authorize } from "../../middleware/auth.middleware.js";
import { methodNotAllowed } from "../../middleware/http-semantics.middleware.js";
import { sendSuccess } from "../../utils/api-response.js";
import { AppError } from "../../utils/app-error.js";
import { logger } from "../../utils/logger.js";
import type { RealtimeTicketStore } from "./realtime-ticket.store.js";

/**
 * POST /api/v1/realtime/tickets
 *
 * Exchanges normal HTTP authentication for a one-time WebSocket ticket:
 *   1. POST here (authenticated like any API call) → { ticket, expiresAt, websocketPath }
 *   2. Within ticketTtlMs: new WebSocket(`wss://host${websocketPath}`)
 * The ticket is consumed by that upgrade; it can't be used twice.
 */
export function createRealtimeTicketRouter(
  store: RealtimeTicketStore,
  authenticate: RequestHandler,
  appConfig: AppConfig,
): Router {
  const router = Router();
  const ttlMs = appConfig.realtime.ticketTtlMs;

  router
    .route("/")
    .post(authenticate, authorize(...ROLES), async (req, res) => {
      if (req.auth === undefined) throw AppError.unauthorized();
      const { ticket, expiresAt } = await store.issue(req.auth, ttlMs);
      logger.info("Realtime ticket issued", { userId: req.auth.id, ttlMs }); // never the ticket itself

      // A credential: no browser or proxy may cache this response.
      res.set("Cache-Control", "no-store");
      sendSuccess(
        res,
        {
          ticket,
          expiresAt: expiresAt.toISOString(),
          expiresInMs: ttlMs,
          websocketPath: `${REALTIME_PATH}?ticket=${encodeURIComponent(ticket)}`,
        },
        { message: "Realtime ticket issued", statusCode: HTTP_STATUS.CREATED },
      );
    })
    .all(methodNotAllowed(["POST"]));

  return router;
}
