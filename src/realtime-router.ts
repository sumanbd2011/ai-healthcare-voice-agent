import type { AppDependencies } from "./dependencies.js";
import type { AppConfig } from "./interfaces/app-config.interface.js";
import { registerChatHandlers, type ChatRealtimeOptions } from "./modules/chat/chat.realtime.js";
import { ChatService } from "./modules/chat/chat.service.js";
import { createChannelAuthorizer } from "./modules/realtime/channel-authorization.js";
import type { MessageRouter } from "./modules/realtime/message-router.js";
import { createDefaultMessageRouter } from "./modules/realtime/realtime-handlers.js";

export type AppMessageRouterOptions = Pick<ChatRealtimeOptions, "now" | "maxResumeMessages" | "typingThrottleMs">;

/**
 * Every WebSocket message type the app supports: the Day 5 core types plus chat.
 * Like dependencies.ts, this is composition only: feature modules register their own handlers.
 */
export function createAppMessageRouter(
  appConfig: AppConfig,
  deps: Pick<AppDependencies, "chatRoomRepository" | "chatMessageRepository" | "presenceTracker" | "rateLimitStore" | "transcriptService">,
  options: AppMessageRouterOptions = {},
): MessageRouter {
  const authorizeChannel = createChannelAuthorizer(appConfig, {
    // Following a call's transcript live is a read of PHI: audited before subscribing (fail closed).
    auditTranscriptSubscribe: (callId, user) => deps.transcriptService.recordLiveAccess(callId, user),
  });
  const router = createDefaultMessageRouter({ authorizeChannel });
  return registerChatHandlers(router, {
    chatService: new ChatService(deps.chatRoomRepository, deps.chatMessageRepository),
    presence: deps.presenceTracker,
    rateLimitStore: deps.rateLimitStore,
    userRateLimit: appConfig.realtime.rateLimit,
    ...options,
  });
}
