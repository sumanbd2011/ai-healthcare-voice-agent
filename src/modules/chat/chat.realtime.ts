import { API_PREFIX } from "../../constants/app.js";
import { ERROR_CODES } from "../../constants/error-codes.js";
import { HTTP_STATUS } from "../../constants/http-status.js";
import type { RealtimeConfig } from "../../interfaces/app-config.interface.js";
import type { RateLimitStore } from "../../middleware/rate-limit.middleware.js";
import { AppError, isAppError } from "../../utils/app-error.js";
import { getErrorMessage } from "../../utils/error-message.js";
import { logger } from "../../utils/logger.js";
import type { MessageContext, MessageRouter } from "../realtime/message-router.js";
import type { RealtimeConnection } from "../realtime/realtime-connection.js";
import type { PresenceTracker } from "./chat-presence.js";
import { chatRoomChannel, MAX_RESUME_MESSAGES, TYPING_THROTTLE_MS } from "./chat.constants.js";
import {
  chatJoinMessageSchema,
  chatLeaveMessageSchema,
  chatSendMessageSchema,
  chatTypingMessageSchema,
  type ChatServerMessage,
  type PresenceStatus,
  type ResumeResult,
} from "./chat.realtime.schemas.js";
import type { ChatService } from "./chat.service.js";

export interface ChatRealtimeOptions {
  chatService: ChatService;
  presence: PresenceTracker;
  /** The same fixed-window store as the HTTP limiter, keyed per USER (all their connections together). */
  rateLimitStore: RateLimitStore;
  /** Per-user chat.send limit. The app passes the realtime limit (REALTIME_RATE_LIMIT_*). */
  userRateLimit: RealtimeConfig["rateLimit"];
  /** Clock (ms) for throttling and rate limiting; tests inject one. */
  now?: () => number;
  maxResumeMessages?: number;
  typingThrottleMs?: number;
}

function send(connection: RealtimeConnection, message: ChatServerMessage, droppable = false): boolean {
  return connection.sendText(JSON.stringify(message), { droppable });
}

/**
 * Operational errors are answered with an `error` message carrying the request's `id`,
 * so the client can tell WHICH message failed. Anything else is rethrown: the server
 * core logs it and closes the connection with 1011.
 */
function replyingWithErrors<M extends { id?: string | undefined }>(
  handler: (message: M, context: MessageContext) => Promise<void>,
): (message: M, context: MessageContext) => Promise<void> {
  return async (message, context) => {
    try {
      await handler(message, context);
    } catch (error: unknown) {
      if (!isAppError(error) || !error.isOperational) throw error;
      send(context.connection, {
        type: "error",
        ...(message.id === undefined ? {} : { id: message.id }),
        payload: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) },
      });
    }
  };
}

/**
 * Registers chat.join / chat.leave / chat.send / chat.typing on an existing router.
 * Never logs message text: only room, message and user IDs.
 */
export function registerChatHandlers(router: MessageRouter, options: ChatRealtimeOptions): MessageRouter {
  const {
    chatService,
    presence,
    rateLimitStore,
    userRateLimit,
    now = Date.now,
    maxResumeMessages = MAX_RESUME_MESSAGES,
    typingThrottleMs = TYPING_THROTTLE_MS,
  } = options;

  /** userId + roomId → when we last broadcast their typing. Metadata only; never the content. */
  const lastTypingAt = new Map<string, number>();

  /** Sends one serialized message to every connection on the room channel (except `skip`). */
  function fanOut(
    manager: MessageContext["manager"],
    roomId: string,
    message: ChatServerMessage,
    skip?: (connection: RealtimeConnection) => boolean,
  ): void {
    const text = JSON.stringify(message);
    // Droppable: a client that is too far behind misses live events, notices the gap in
    // `sequence`, and catches up with chat.join { lastSequence } or REST history.
    for (const connection of manager.subscribers(chatRoomChannel(roomId))) {
      if (!skip?.(connection)) connection.sendText(text, { droppable: true });
    }
  }

  /** Tells everyone who shares a room with `userId` (and has a chat connection) about their status. */
  async function notifyPresence(userId: string, status: PresenceStatus): Promise<void> {
    const mates = await chatService.roomMatesOf(userId);
    const text = JSON.stringify({ type: "presence.update", payload: { userId, status, at: new Date(now()).toISOString() } });
    for (const mateId of mates) {
      for (const connection of presence.connectionsOf(mateId)) connection.sendText(text, { droppable: true });
    }
  }

  /**
   * A connection counts toward presence from its first chat.join until it closes.
   * Returns true if this made the user come online.
   */
  function trackPresence(connection: RealtimeConnection): boolean {
    if (presence.isTracked(connection)) return false;
    const cameOnline = presence.add(connection);
    void connection.closed.then(async () => {
      if (!presence.remove(connection)) return;
      try {
        await notifyPresence(connection.user.id, "offline");
      } catch (error: unknown) {
        logger.error("Presence update failed", { userId: connection.user.id, error: getErrorMessage(error) });
      }
    });
    return cameOnline;
  }

  return router
    .on(
      chatJoinMessageSchema,
      replyingWithErrors(async (message, { connection, manager }) => {
        const { roomId, lastSequence: clientLastSequence } = message.payload;
        const room = await chatService.requireMember(roomId, connection.user); // 403 for non-members
        manager.subscribe(connection, chatRoomChannel(roomId));

        let resume: ResumeResult | null = null;
        let replay: Awaited<ReturnType<ChatService["getMissedMessages"]>>["messages"] = [];
        if (clientLastSequence !== undefined) {
          const missed = await chatService.getMissedMessages(roomId, clientLastSequence, maxResumeMessages);
          replay = missed.messages;
          resume = missed.tooMany
            ? {
                status: "too_many",
                afterSequence: clientLastSequence,
                historyPath: `${API_PREFIX}/chat/rooms/${roomId}/messages?afterSequence=${clientLastSequence}`,
              }
            : { status: "replayed", count: replay.length };
        }

        // Count this connection before building the member list, so the joiner is shown online.
        const cameOnline = trackPresence(connection);

        send(connection, {
          type: "chat.joined",
          ...(message.id === undefined ? {} : { id: message.id }),
          payload: {
            roomId,
            name: room.name,
            lastSequence: Math.max(await chatService.lastSequence(roomId), replay.at(-1)?.sequence ?? 0),
            members: room.memberIds.map((userId) => ({ userId, online: presence.isOnline(userId) })),
            resume,
          },
        });
        // Replayed messages were explicitly requested: not droppable.
        for (const missed of replay) send(connection, { type: "chat.message", payload: { ...missed, replay: true } });

        if (cameOnline) await notifyPresence(connection.user.id, "online");
      }),
    )
    .on(
      chatLeaveMessageSchema,
      replyingWithErrors(async (message, { connection, manager }) => {
        manager.unsubscribe(connection, chatRoomChannel(message.payload.roomId));
        send(connection, {
          type: "chat.left",
          ...(message.id === undefined ? {} : { id: message.id }),
          payload: { roomId: message.payload.roomId },
        });
      }),
    )
    .on(
      chatSendMessageSchema,
      replyingWithErrors(async (message, { connection, manager }) => {
        const { roomId, clientMessageId, text } = message.payload;
        const user = connection.user;
        const ack = (stored: { id: string; sequence: number }, duplicate: boolean) =>
          send(connection, {
            type: "chat.ack",
            ...(message.id === undefined ? {} : { id: message.id }),
            payload: { roomId, clientMessageId, messageId: stored.id, sequence: stored.sequence, duplicate },
          });

        await chatService.requireMember(roomId, user);

        // A retry of something already stored: same ack again, nothing new stored or broadcast,
        // and it doesn't count against the rate limit.
        const existing = await chatService.findSentMessage(roomId, user.id, clientMessageId);
        if (existing !== undefined) {
          ack(existing, true);
          return;
        }

        // Per USER, across all their connections (the per-connection limit can't see that).
        const currentTime = now();
        const hit = await rateLimitStore.hit(`realtime:user:${user.id}`, userRateLimit.windowMs, currentTime);
        if (hit.count > userRateLimit.maxMessages) {
          throw new AppError({
            message: "Chat message rate limit exceeded; retry later with the same clientMessageId",
            statusCode: HTTP_STATUS.TOO_MANY_REQUESTS,
            code: ERROR_CODES.TOO_MANY_REQUESTS,
            details: { clientMessageId, retryAfterMs: Math.max(0, hit.resetAt - currentTime), ...userRateLimit },
          });
        }

        const { message: stored, created } = await chatService.sendMessage({ roomId, clientMessageId, text }, user);
        ack(stored, !created);
        if (created) fanOut(manager, roomId, { type: "chat.message", payload: stored });
      }),
    )
    .on(
      chatTypingMessageSchema,
      replyingWithErrors(async (message, { connection, manager }) => {
        const { roomId } = message.payload;
        // Joining already proved membership; typing is too frequent to hit the repository each time.
        if (!connection.channels.has(chatRoomChannel(roomId))) {
          throw AppError.forbidden("Join the room before sending typing indicators");
        }

        const key = `${connection.user.id}\u0000${roomId}`;
        const currentTime = now();
        const last = lastTypingAt.get(key);
        if (last !== undefined && currentTime - last < typingThrottleMs) return; // throttled: silently dropped
        lastTypingAt.set(key, currentTime);
        if (lastTypingAt.size > 10_000) {
          for (const [entryKey, at] of lastTypingAt) if (currentTime - at >= typingThrottleMs) lastTypingAt.delete(entryKey);
        }

        // Ephemeral: broadcast to the room's other users, never stored.
        fanOut(manager, roomId, { type: "chat.typing", payload: { roomId, userId: connection.user.id } }, (c) => c.user.id === connection.user.id);
      }),
    );
}
