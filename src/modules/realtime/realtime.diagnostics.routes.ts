import { Router } from "express";
import { z } from "zod";

import type { AppConfig } from "../../interfaces/app-config.interface.js";
import { requireJsonBody } from "../../middleware/http-semantics.middleware.js";
import { getValidated, validateRequest } from "../../middleware/validate-request.middleware.js";
import { sendSuccess } from "../../utils/api-response.js";
import type { ConnectionManager } from "./connection-manager.js";
import { channelNameSchema } from "./realtime.schemas.js";

const broadcastRequest = {
  body: z.strictObject({
    channel: channelNameSchema,
    data: z.record(z.string(), z.unknown()),
  }),
};

/**
 * Development-only WebSocket diagnostics, mounted at /api/v1/diagnostics/realtime.
 * Shows counters and metadata only, never message contents.
 */
export function createRealtimeDiagnosticsRouter(manager: ConnectionManager, appConfig: AppConfig): Router {
  const router = Router();

  router.get("/", (_req, res) => {
    sendSuccess(
      res,
      {
        activeConnections: manager.size,
        maxConnections: appConfig.realtime.maxConnections,
        channels: manager.channelSummaries(),
        connections: manager.summaries(),
      },
      { message: "Realtime connections" },
    );
  });

  // Lets you try channel subscriptions by hand until real server-side events exist.
  router.post("/broadcast", requireJsonBody, validateRequest(broadcastRequest), (req, res) => {
    const { body } = getValidated(req, broadcastRequest);
    const delivered = manager.broadcast(body.channel, body.data);
    sendSuccess(res, { channel: body.channel, delivered }, { message: "Broadcast sent" });
  });

  return router;
}
