import type { Server } from "node:http";

import { TWILIO_MEDIA_PATH } from "./constants/app.js";
import type { AppDependencies } from "./dependencies.js";
import type { AppConfig } from "./interfaces/app-config.interface.js";
import type { MessageRouter } from "./modules/realtime/message-router.js";
import { createRealtimeServer, type RealtimeServer } from "./modules/realtime/realtime.server.js";
import { createCallService } from "./modules/telephony/call-service.factory.js";
import { createTwilioMediaServer, type TwilioMediaServer, type TwilioMediaServerOptions } from "./modules/telephony/media/twilio-media.server.js";
import { createUpgradeDispatcher, type UpgradeHandler } from "./upgrade-dispatcher.js";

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
  const handleUpgrade = createUpgradeDispatcher(routes, realtime.handleUpgrade);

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
