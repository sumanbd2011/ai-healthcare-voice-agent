import type { Entity } from "../../interfaces/repository.interface.js";
import type { RoomType } from "./chat.constants.js";

/** How a chat room is STORED (future table: ChatRooms + ChatRoomMembers). */
export interface ChatRoomEntity extends Entity {
  readonly id: string;
  name: string;
  type: RoomType;
  /** Includes the creator. A direct room always has exactly two members. */
  memberIds: string[];
  createdBy: string;
  createdAt: string;
}

/**
 * How a chat message is STORED (future table: ChatMessages).
 * `sequence` is per room and strictly increasing (1, 2, 3, ...): it gives every client the
 * same order and lets a reconnecting client ask for "everything after N".
 * (roomId, senderId, clientMessageId) is unique: the idempotency key for retries.
 */
export interface ChatMessageEntity extends Entity {
  readonly id: string;
  roomId: string;
  senderId: string;
  clientMessageId: string;
  sequence: number;
  /** May contain PHI. Never log it. */
  text: string;
  createdAt: string;
}
