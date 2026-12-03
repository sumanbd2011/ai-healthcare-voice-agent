import { randomUUID } from "node:crypto";

import type { Repository } from "../../interfaces/repository.interface.js";
import { InMemoryRepository } from "../../repositories/in-memory.repository.js";
import { paginateArray, type PageRequest, type PageResult } from "../../utils/pagination.js";
import type { ChatMessageEntity, ChatRoomEntity } from "./chat.entity.js";

// ---------------------------------------------------------------------------
// Rooms
// ---------------------------------------------------------------------------

/** Data-access contract for rooms. The service depends on this, never on the in-memory class. */
export interface ChatRoomRepository extends Repository<ChatRoomEntity> {
  /** The member's rooms, newest first. SQL: JOIN ChatRoomMembers ... ORDER BY CreatedAt DESC OFFSET/FETCH. */
  findPageForMember(userId: string, page: PageRequest): Promise<PageResult<ChatRoomEntity>>;
  findAllForMember(userId: string): Promise<ChatRoomEntity[]>;
  findDirectRoom(userA: string, userB: string): Promise<ChatRoomEntity | undefined>;
  /** Adds members that aren't in the room yet (one atomic step). undefined = room not found. */
  addMembers(roomId: string, userIds: readonly string[]): Promise<ChatRoomEntity | undefined>;
}

export class InMemoryChatRoomRepository extends InMemoryRepository<ChatRoomEntity> implements ChatRoomRepository {
  async findPageForMember(userId: string, page: PageRequest): Promise<PageResult<ChatRoomEntity>> {
    const rooms = (await this.findAllForMember(userId)).sort(
      // Tie-break on id so pages never overlap or skip rooms.
      (a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id),
    );
    return paginateArray(rooms, page);
  }

  async findAllForMember(userId: string): Promise<ChatRoomEntity[]> {
    return (await this.findAll()).filter((room) => room.memberIds.includes(userId));
  }

  async findDirectRoom(userA: string, userB: string): Promise<ChatRoomEntity | undefined> {
    return (await this.findAll()).find(
      (room) => room.type === "direct" && room.memberIds.includes(userA) && room.memberIds.includes(userB),
    );
  }

  private writes: Promise<unknown> = Promise.resolve();

  addMembers(roomId: string, userIds: readonly string[]): Promise<ChatRoomEntity | undefined> {
    // Read-modify-write: serialized so two concurrent adds can't overwrite each other.
    // (SQL: INSERT INTO ChatRoomMembers ... WHERE NOT EXISTS, no read needed.)
    const result = this.writes.then(async () => {
      const room = await this.findById(roomId);
      if (room === undefined) return undefined;
      return this.update(roomId, { memberIds: [...new Set([...room.memberIds, ...userIds])] });
    });
    this.writes = result.catch(() => undefined);
    return result;
  }
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export type NewChatMessage = Omit<ChatMessageEntity, "id" | "sequence">;

export interface AppendResult {
  message: ChatMessageEntity;
  /** false = this (roomId, senderId, clientMessageId) was already stored; `message` is the original. */
  created: boolean;
}

/**
 * Data-access contract for messages. `append` assigns the room's next sequence number and
 * enforces idempotency in one atomic step. In SQL Server: a transaction that increments
 * the room's counter, plus a UNIQUE index on (RoomId, SenderId, ClientMessageId).
 */
export interface ChatMessageRepository {
  append(input: NewChatMessage): Promise<AppendResult>;
  findByClientMessageId(roomId: string, senderId: string, clientMessageId: string): Promise<ChatMessageEntity | undefined>;
  /** Oldest first: sequence > afterSequence, at most `limit`. */
  findAfter(roomId: string, afterSequence: number, limit: number): Promise<ChatMessageEntity[]>;
  /** Oldest first: the newest `limit` messages with sequence < beforeSequence (all messages if undefined). */
  findBefore(roomId: string, beforeSequence: number | undefined, limit: number): Promise<ChatMessageEntity[]>;
  /** Sequence of the newest message, 0 if none. */
  lastSequence(roomId: string): Promise<number>;
}

const idempotencyKey = (roomId: string, senderId: string, clientMessageId: string) =>
  `${roomId}\u0000${senderId}\u0000${clientMessageId}`;

export class InMemoryChatMessageRepository implements ChatMessageRepository {
  /** Per room, in sequence order. */
  private readonly byRoom = new Map<string, ChatMessageEntity[]>();
  private readonly byIdempotencyKey = new Map<string, ChatMessageEntity>();

  async append(input: NewChatMessage): Promise<AppendResult> {
    // No `await` in this method: check + assign sequence + insert can't interleave with another append.
    const key = idempotencyKey(input.roomId, input.senderId, input.clientMessageId);
    const existing = this.byIdempotencyKey.get(key);
    if (existing !== undefined) return { message: structuredClone(existing), created: false };

    const messages = this.byRoom.get(input.roomId) ?? [];
    const message: ChatMessageEntity = {
      ...structuredClone(input),
      id: randomUUID(),
      sequence: (messages.at(-1)?.sequence ?? 0) + 1,
    };
    messages.push(message);
    this.byRoom.set(input.roomId, messages);
    this.byIdempotencyKey.set(key, message);
    return { message: structuredClone(message), created: true };
  }

  async findByClientMessageId(roomId: string, senderId: string, clientMessageId: string) {
    const message = this.byIdempotencyKey.get(idempotencyKey(roomId, senderId, clientMessageId));
    return message === undefined ? undefined : structuredClone(message);
  }

  async findAfter(roomId: string, afterSequence: number, limit: number): Promise<ChatMessageEntity[]> {
    const messages = this.byRoom.get(roomId) ?? [];
    return structuredClone(messages.filter((m) => m.sequence > afterSequence).slice(0, limit));
  }

  async findBefore(roomId: string, beforeSequence: number | undefined, limit: number): Promise<ChatMessageEntity[]> {
    const messages = this.byRoom.get(roomId) ?? [];
    const older = beforeSequence === undefined ? messages : messages.filter((m) => m.sequence < beforeSequence);
    return structuredClone(older.slice(Math.max(0, older.length - limit)));
  }

  async lastSequence(roomId: string): Promise<number> {
    return this.byRoom.get(roomId)?.at(-1)?.sequence ?? 0;
  }
}
