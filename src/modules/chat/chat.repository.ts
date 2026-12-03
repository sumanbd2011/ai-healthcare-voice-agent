import { randomUUID } from "node:crypto";

import type { CreateInput } from "../../interfaces/repository.interface.js";
import { InMemoryRepository } from "../../repositories/in-memory.repository.js";
import { DuplicateKeyError } from "../../repositories/repository-errors.js";
import { paginateArray, type PageRequest, type PageResult } from "../../utils/pagination.js";
import type { ChatMessageEntity, ChatRoomEntity } from "./chat.entity.js";

// ---------------------------------------------------------------------------
// Rooms
// ---------------------------------------------------------------------------

export type NewChatRoom = CreateInput<ChatRoomEntity>;

/**
 * The unique key of a direct room: its two member IDs, sorted, joined by "|" (user IDs can't
 * contain "|"). The same in memory and in SQL Server (ChatRooms.DirectKey + a filtered unique index).
 */
export function directRoomKey(memberIds: readonly string[]): string {
  return [...memberIds].sort().join("|");
}

/**
 * Data-access contract for rooms. The service depends on this, never on an implementation;
 * tests/contracts/chat-repository.contract.ts proves memory and SQL Server behave the same.
 * User IDs are case-sensitive. A second direct room for the same pair → DuplicateKeyError("members").
 */
export interface ChatRoomRepository {
  findById(id: string): Promise<ChatRoomEntity | undefined>;
  create(input: NewChatRoom): Promise<ChatRoomEntity>;
  /** The member's rooms, newest first. SQL: JOIN ChatRoomMembers ... ORDER BY CreatedAt DESC OFFSET/FETCH. */
  findPageForMember(userId: string, page: PageRequest): Promise<PageResult<ChatRoomEntity>>;
  findAllForMember(userId: string): Promise<ChatRoomEntity[]>;
  findDirectRoom(userA: string, userB: string): Promise<ChatRoomEntity | undefined>;
  /** Adds members that aren't in the room yet (one atomic step). undefined = room not found. */
  addMembers(roomId: string, userIds: readonly string[]): Promise<ChatRoomEntity | undefined>;
}

export class InMemoryChatRoomRepository extends InMemoryRepository<ChatRoomEntity> implements ChatRoomRepository {
  override async findById(id: string): Promise<ChatRoomEntity | undefined> {
    return super.findById(id.toLowerCase());
  }

  override create(input: NewChatRoom): Promise<ChatRoomEntity> {
    // Checked and inserted without an `await` in between: the in-memory twin of UX_ChatRooms_DirectKey.
    if (input.type === "direct") {
      const key = directRoomKey(input.memberIds);
      for (const room of this.snapshot()) {
        if (room.type === "direct" && directRoomKey(room.memberIds) === key) return Promise.reject(new DuplicateKeyError("members"));
      }
    }
    return super.create(input);
  }

  async findPageForMember(userId: string, page: PageRequest): Promise<PageResult<ChatRoomEntity>> {
    return paginateArray(await this.findAllForMember(userId), page);
  }

  /** Newest first; tie-break on id so pages never overlap or skip rooms. */
  async findAllForMember(userId: string): Promise<ChatRoomEntity[]> {
    return (await this.findAll())
      .filter((room) => room.memberIds.includes(userId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  }

  async findDirectRoom(userA: string, userB: string): Promise<ChatRoomEntity | undefined> {
    const key = directRoomKey([userA, userB]);
    return (await this.findAll()).find((room) => room.type === "direct" && directRoomKey(room.memberIds) === key);
  }

  private writes: Promise<unknown> = Promise.resolve();

  addMembers(roomId: string, userIds: readonly string[]): Promise<ChatRoomEntity | undefined> {
    // Read-modify-write: serialized so two concurrent adds can't overwrite each other.
    // (SQL: INSERT INTO ChatRoomMembers ... WHERE NOT EXISTS, no read needed.)
    const result = this.writes.then(async () => {
      const room = await this.findById(roomId);
      if (room === undefined) return undefined;
      return this.update(room.id, { memberIds: [...new Set([...room.memberIds, ...userIds])] });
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

// Room IDs are GUIDs and compare case-insensitively (as in SQL Server); sender and client IDs are case-sensitive.
const roomKey = (roomId: string): string => roomId.toLowerCase();
const idempotencyKey = (roomId: string, senderId: string, clientMessageId: string) =>
  `${roomKey(roomId)}\u0000${senderId}\u0000${clientMessageId}`;

export class InMemoryChatMessageRepository implements ChatMessageRepository {
  /** Per room, in sequence order. */
  private readonly byRoom = new Map<string, ChatMessageEntity[]>();
  private readonly byIdempotencyKey = new Map<string, ChatMessageEntity>();

  async append(input: NewChatMessage): Promise<AppendResult> {
    // No `await` in this method: check + assign sequence + insert can't interleave with another append.
    const key = idempotencyKey(input.roomId, input.senderId, input.clientMessageId);
    const existing = this.byIdempotencyKey.get(key);
    if (existing !== undefined) return { message: structuredClone(existing), created: false };

    const roomId = roomKey(input.roomId);
    const messages = this.byRoom.get(roomId) ?? [];
    const message: ChatMessageEntity = {
      ...structuredClone(input),
      roomId,
      id: randomUUID(),
      sequence: (messages.at(-1)?.sequence ?? 0) + 1,
    };
    messages.push(message);
    this.byRoom.set(roomId, messages);
    this.byIdempotencyKey.set(key, message);
    return { message: structuredClone(message), created: true };
  }

  async findByClientMessageId(roomId: string, senderId: string, clientMessageId: string) {
    const message = this.byIdempotencyKey.get(idempotencyKey(roomId, senderId, clientMessageId));
    return message === undefined ? undefined : structuredClone(message);
  }

  async findAfter(roomId: string, afterSequence: number, limit: number): Promise<ChatMessageEntity[]> {
    const messages = this.byRoom.get(roomKey(roomId)) ?? [];
    return structuredClone(messages.filter((m) => m.sequence > afterSequence).slice(0, limit));
  }

  async findBefore(roomId: string, beforeSequence: number | undefined, limit: number): Promise<ChatMessageEntity[]> {
    const messages = this.byRoom.get(roomKey(roomId)) ?? [];
    const older = beforeSequence === undefined ? messages : messages.filter((m) => m.sequence < beforeSequence);
    return structuredClone(older.slice(Math.max(0, older.length - limit)));
  }

  async lastSequence(roomId: string): Promise<number> {
    return this.byRoom.get(roomKey(roomId))?.at(-1)?.sequence ?? 0;
  }
}
