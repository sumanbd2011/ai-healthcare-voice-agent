import { randomUUID } from "node:crypto";
import type { Server } from "node:http";

import { TWILIO_MEDIA_PATH } from "./constants/app.js";
import type { AppDependencies } from "./dependencies.js";
import { ERROR_CODES } from "./constants/error-codes.js";
import type { AppConfig } from "./interfaces/app-config.interface.js";
import { createPublicHostPolicy, PUBLIC_UPGRADE_PATHS } from "./middleware/public-host-guard.middleware.js";
import { CallAgents } from "./modules/conversation/receptionist/call-agents.js";
import { createReceptionistToolDeps } from "./modules/conversation/receptionist/receptionist.factory.js";
import type { MessageRouter } from "./modules/realtime/message-router.js";
import { createRealtimeServer, type RealtimeServer, rejectUpgrade } from "./modules/realtime/realtime.server.js";
import { createCallService } from "./modules/telephony/call-service.factory.js";
import { createSttHandlerFactory } from "./modules/speech/stt/stt-media-handler.js";
import { combineHandlerFactories } from "./modules/telephony/media/combine-handlers.js";
import { createEchoHandlerFactory } from "./modules/telephony/media/dev-echo-handler.js";
import type { MediaStreamHandlerFactory } from "./modules/telephony/media/media-stream-session.js";
import { createTwilioMediaServer, type TwilioMediaServer, type TwilioMediaServerOptions } from "./modules/telephony/media/twilio-media.server.js";
import { VOICE_TEST_MEDIA_PATH } from "./modules/telephony/voice-test/voice-test.constants.js";
import { voiceTestUpgradeAuthorizer } from "./modules/telephony/voice-test/voice-test.upgrade.js";
import { createUpgradeDispatcher, pathnameOf, type UpgradeHandler } from "./upgrade-dispatcher.js";
import { AppError } from "./utils/app-error.js";
import { logger } from "./utils/logger.js";

export interface WebSocketEndpoints {
  readonly realtime: RealtimeServer;
  /** null when Twilio is not configured (production without TWILIO_*): the path then answers 404. */
  readonly twilioMedia: TwilioMediaServer | null;
  /** The dashboard's local voice test; null in production (the path then answers 404). */
  readonly voiceTestMedia: TwilioMediaServer | null;
  /** The voice agent on calls in text mode (AGENT_ON_CALLS, step 6.6); null when off or without STT/LLM. */
  readonly callAgents: CallAgents | null;
  readonly handleUpgrade: UpgradeHandler;
  attach(server: Server): void;
  /** Closes every WebSocket (1001), waiting for Media Streams to record their call's end. */
  close(timeoutMs?: number): Promise<void>;
}

export interface WebSocketEndpointOptions {
  router: MessageRouter;
  /** Test hooks for the Media Streams server (timeouts, an audio handler). */
  media?: Partial<Pick<TwilioMediaServerOptions, "handlerFactory" | "startTimeoutMs" | "idleTimeoutMs" | "handlerEndTimeoutMs" | "maxBufferedBytes">>;
}

/** Composition only: the realtime server at /ws/v1/realtime, Twilio Media Streams and the local voice test, on one port. */
export function createWebSocketEndpoints(
  appConfig: AppConfig,
  deps: AppDependencies,
  { router, media = {} }: WebSocketEndpointOptions,
): WebSocketEndpoints {
  const realtime = createRealtimeServer(appConfig, deps, { router });
  const twilio = appConfig.telephony.twilio;
  const calls = createCallService(appConfig, deps);
  // Who consumes a call's audio: speech-to-text (STT_PROVIDER) and, until the voice agent exists,
  // the development echo (DEV_MEDIA_ECHO). Tests may replace the whole set with media.handlerFactory.
  const consumers: MediaStreamHandlerFactory[] = [];
  // The receptionist hears what speech-to-text hears: it needs both providers (step 6.6, text mode).
  const callAgents =
    appConfig.agent.onCalls && deps.sttProvider !== null && deps.llmProvider !== null
      ? new CallAgents({
          config: appConfig,
          provider: deps.llmProvider,
          tools: createReceptionistToolDeps(appConfig, deps),
          calls: deps.callRepository,
          transcripts: deps.transcriptService,
          onCallChanged: deps.callEvents,
        })
      : null;
  if (deps.sttProvider !== null) {
    const transcripts = deps.transcriptService;
    consumers.push(
      createSttHandlerFactory({
        provider: deps.sttProvider,
        language: appConfig.speech.stt.language,
        onStarted: (callId) => callAgents?.start(callId),
        // Finals are stored (redacted) and broadcast; interims are broadcast only (step 5.4). The agent answers finals.
        onEvent: (callId, event) => {
          transcripts.handleSttEvent(callId, event);
          callAgents?.hear(callId, event);
        },
        // The agent stops, then the call's last sentences (the caller's and the agent's) are stored
        // before its end is recorded and broadcast.
        onFinished: async (callId) => {
          await callAgents?.finish(callId);
          await transcripts.settle(callId);
        },
      }),
    );
  }
  if (appConfig.telephony.devMediaEcho) consumers.push(createEchoHandlerFactory());
  const handlerFactory = media.handlerFactory ?? combineHandlerFactories(consumers);
  const shared = { ...media, calls, ...(handlerFactory === undefined ? {} : { handlerFactory }) };
  const twilioMedia = twilio === null ? null : createTwilioMediaServer(appConfig.telephony, twilio, shared);
  // The dashboard's local voice test (step 5.1, development only): the same Media Streams server
  // code, the same CallService and audio handler; only the upgrade check differs (a one-time ticket
  // for staff instead of Twilio's signature).
  const voiceTestMedia =
    twilio === null || appConfig.isProduction
      ? null
      : createTwilioMediaServer(appConfig.telephony, twilio, {
          ...shared,
          path: VOICE_TEST_MEDIA_PATH,
          authorizeUpgrade: voiceTestUpgradeAuthorizer(appConfig, deps.realtimeTicketStore),
        });
  const routes = new Map<string, UpgradeHandler>();
  if (twilioMedia !== null) routes.set(TWILIO_MEDIA_PATH, twilioMedia.handleUpgrade);
  if (voiceTestMedia !== null) routes.set(VOICE_TEST_MEDIA_PATH, voiceTestMedia.handleUpgrade);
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
    voiceTestMedia,
    callAgents,
    handleUpgrade,
    attach(server) {
      server.on("upgrade", handleUpgrade);
    },
    async close(timeoutMs) {
      await Promise.all([realtime.close(timeoutMs), twilioMedia?.close(timeoutMs), voiceTestMedia?.close(timeoutMs)]);
    },
  };
}
