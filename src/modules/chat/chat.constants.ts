export const ROOM_TYPES = ["direct", "group"] as const;
export type RoomType = (typeof ROOM_TYPES)[number];

export const MAX_ROOM_NAME_LENGTH = 100;
export const MAX_MESSAGE_TEXT_LENGTH = 2000;
/** Creator included. */
export const MAX_GROUP_MEMBERS = 50;
export const MAX_MEMBERS_PER_ADD = 20;

export const DEFAULT_ROOMS_PAGE_SIZE = 20;
export const MAX_ROOMS_PAGE_SIZE = 100;

export const DEFAULT_HISTORY_LIMIT = 50;
export const MAX_HISTORY_LIMIT = 100;

/** chat.join resume: replay at most this many missed messages; beyond it, use REST history. */
export const MAX_RESUME_MESSAGES = 100;
/** At most one chat.typing broadcast per user per room in this window. */
export const TYPING_THROTTLE_MS = 2_000;

/** Every chat channel starts with this; the generic `subscribe` message may not use it. */
export const CHAT_CHANNEL_PREFIX = "chat.";

/** The WebSocket channel carrying one room's live events. */
export function chatRoomChannel(roomId: string): string {
  return `${CHAT_CHANNEL_PREFIX}room.${roomId}`;
}
