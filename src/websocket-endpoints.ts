import { randomUUID } from "node:crypto";
import type { Server } from "node:http";

import { TWILIO_MEDIA_PATH } from "./constants/app.js";
import type { AppDependencies } from "./dependencies.js";
import { ERROR_CODES } from "./constants/error-codes.js";
import type { AppConfig } from "./interfaces/app-config.interface.js";
import { createPublicHostPolicy, PUBLIC_UPGRADE_PATHS } from "./middleware/public-host-guard.middleware.js";
import type { MessageRouter } from "./modules/realtime/message-router.js";
import { createRealtimeServer, type RealtimeServer, rejectUpgrade } from "./modules/realtime/realtime.server.js";
import { createCallService } from "./modules/telephony/call-service.factory.js";
import { createTwilioMediaServer, type TwilioMediaServer, type TwilioMediaServerOptions } from "./modules/telephony/media/twilio-media.server.js";
import { createUpgradeDispatcher, pathnameOf, type UpgradeHandler } from "./upgrade-dispatcher.js";
import { AppError } from "./utils/app-error.js";
import { logger } from "./utils/logger.js";

export interface WebSocketEndpoints {
  readonly realtime: RealtimeServer;
  /** null when Twilio is not configured (production without TWILIO_*): the path then answers 404. */
  readonly twilioMedia: TwilioMediaServer | null;
  readonly handleUpgrade: UpgradeHandler;
  attach(server: Server): void;
  /** Closes every WebSocket (1001), waiting for Media Streams to record their call's end. */
  close(timeoutMs?: number): Promise<void>;
}

export interface WebSocketEndpointOptions {
  router: MessageRouter;
  /** Test hooks for the Media Streams server (timeouts, an audio handler). */
  media?: Omit<Partial<TwilioMediaServerOptions>, "calls">;
}

/** Composition only: the realtime server at /ws/v1/realtime and Twilio Media Streams, on one port. */
export function createWebSocketEndpoints(
  appConfig: AppConfig,
  deps: AppDependencies,
  { router, media = {} }: WebSocketEndpointOptions,
): WebSocketEndpoints {
  const realtime = createRealtimeServer(appConfig, deps, { router });
  const twilio = appConfig.telephony.twilio;
  const twilioMedia =
    twilio === null ? null : createTwilioMediaServer(appConfig.telephony, twilio, { calls: createCallService(appConfig, deps), ...media });
  const routes = new Map<string, UpgradeHandler>();
  if (twilioMedia !== null) routes.set(TWILIO_MEDIA_PATH, twilioMedia.handleUpgrade);
  const dispatch = createUpgradeDispatcher(routes, realtime.handleUpgrade);
  // The development tunnel guard (public-host-guard.middleware.ts): through the public host, only
  // Media Streams may upgrade; anything else gets the same 404 as an unknown path.
  const publicHost = createPublicHostPolicy(appConfig);
  const handleUpgrade: UpgradeHandler = (req, socket, head) => {
    const pathname = pathnameOf(req.url);
    if (publicHost.isPublic(req.headers) && !PUBLIC_UPGRADE_PATHS.has(pathname)) {
      logger.warn("Blocked a WebSocket upgrade from the public tunnel", { path: pathname });
      rejectUpgrade(socket, AppError.notFound(`No WebSocket endpoint at ${pathname}`, ERROR_CODES.ROUTE_NOT_FOUND), randomUUID());
      return;
    }
    dispatch(req, socket, head);
  };

  return {
    realtime,
    twilioMedia,
    handleUpgrade,
    attach(server) {
      server.on("upgrade", handleUpgrade);
    },
    async close(timeoutMs) {
      await Promise.all([realtime.close(timeoutMs), twilioMedia?.close(timeoutMs)]);
    },
  };
}
