import type { AuthenticatedUser } from "../../interfaces/auth.interface.js";
import { DuplicateKeyError } from "../../repositories/repository-errors.js";
import type { PaginationMeta } from "../../types/api-response.types.js";
import { AppError } from "../../utils/app-error.js";
import { logger } from "../../utils/logger.js";
import { buildPaginationMeta } from "../../utils/pagination.js";
import { MAX_GROUP_MEMBERS } from "./chat.constants.js";
import type { ChatMessageEntity, ChatRoomEntity } from "./chat.entity.js";
import { toChatMessageResponse, toChatRoomResponse } from "./chat.mapper.js";
import type { ChatMessageRepository, ChatRoomRepository } from "./chat.repository.js";
import type {
  AddMembersDto,
  ChatHistoryResponseDto,
  ChatMessageResponseDto,
  ChatRoomResponseDto,
  CreateRoomDto,
  HistoryQueryDto,
  ListRoomsQueryDto,
} from "./chat.schemas.js";

export interface ChatRoomPage {
  items: ChatRoomResponseDto[];
  pagination: PaginationMeta;
}

export interface SendMessageInput {
  roomId: string;
  clientMessageId: string;
  /** Already validated: trimmed, 1-2000 characters. */
  text: string;
}

export interface SendMessageResult {
  message: ChatMessageResponseDto;
  /** false = a retry of an already stored message (same clientMessageId); nothing new was stored. */
  created: boolean;
}

export interface MissedMessages {
  messages: ChatMessageResponseDto[];
  /** More than `max` were missed; none are returned and the client should page REST history. */
  tooMany: boolean;
}

/**
 * Business rules for chat, shared by the REST controller and the WebSocket handlers.
 *
 * Access rule: only members can see a room or its messages. A non-member gets the same
 * 403 whether the room exists or not, so room IDs can't be probed. Admins may manage
 * membership (and so learn that a room exists), but cannot read messages they aren't part of.
 *
 * Message text may contain PHI: it is stored and returned to members, never logged.
 */
export class ChatService {
  private readonly rooms: ChatRoomRepository;
  private readonly messages: ChatMessageRepository;
  private readonly now: () => Date;

  constructor(rooms: ChatRoomRepository, messages: ChatMessageRepository, now: () => Date = () => new Date()) {
    this.rooms = rooms;
    this.messages = messages;
    this.now = now;
  }

  // -------------------------------------------------------------------------
  // Rooms
  // -------------------------------------------------------------------------

  async createRoom(input: CreateRoomDto, actor: AuthenticatedUser): Promise<ChatRoomResponseDto> {
    const others = [...new Set(input.memberIds)].filter((id) => id !== actor.id);

    if (input.type === "direct") {
      if (others.length !== 1) throw AppError.badRequest("A direct room needs exactly one other member (not yourself)");
      const existing = await this.rooms.findDirectRoom(actor.id, others[0] ?? "");
      if (existing !== undefined) {
        throw AppError.conflict("A direct room with this user already exists", { roomId: existing.id });
      }
    } else if (others.length + 1 > MAX_GROUP_MEMBERS) {
      throw AppError.badRequest(`A group room can have at most ${MAX_GROUP_MEMBERS} members`);
    }

    let room: ChatRoomEntity;
    try {
      room = await this.rooms.create({
        name: input.name,
        type: input.type,
        memberIds: [actor.id, ...others],
        createdBy: actor.id,
        createdAt: this.now().toISOString(),
      });
    } catch (error) {
      // Two concurrent requests for the same pair both passed the check above; the repository
      // (in SQL Server: the filtered unique index) let exactly one through.
      if (!(error instanceof DuplicateKeyError) || input.type !== "direct") throw error;
      const existing = await this.rooms.findDirectRoom(actor.id, others[0] ?? "");
      throw AppError.conflict("A direct room with this user already exists", existing === undefined ? undefined : { roomId: existing.id });
    }
    logger.info("Chat room created", { roomId: room.id, type: room.type, memberCount: room.memberIds.length, actorId: actor.id });
    return toChatRoomResponse(room, 0);
  }

  async listRooms(query: ListRoomsQueryDto, actor: AuthenticatedUser): Promise<ChatRoomPage> {
    const { items, totalRecords } = await this.rooms.findPageForMember(actor.id, query);
    return {
      items: await Promise.all(items.map(async (room) => toChatRoomResponse(room, await this.messages.lastSequence(room.id)))),
      pagination: buildPaginationMeta(totalRecords, query),
    };
  }

  async getRoom(roomId: string, actor: AuthenticatedUser): Promise<ChatRoomResponseDto> {
    const room = await this.requireMember(roomId, actor);
    return toChatRoomResponse(room, await this.messages.lastSequence(roomId));
  }

  /** Group rooms only. Existing members may add people; admins may add to any room. */
  async addMembers(roomId: string, input: AddMembersDto, actor: AuthenticatedUser): Promise<ChatRoomResponseDto> {
    const room = await this.rooms.findById(roomId);
    const isAdmin = actor.roles.includes("admin");
    if (!isAdmin && (room === undefined || !room.memberIds.includes(actor.id))) throw notAMember();
    if (room === undefined) throw AppError.notFound(`Chat room ${roomId} not found`);
    if (room.type === "direct") throw AppError.badRequest("Members can't be added to a direct room");

    const newIds = [...new Set(input.userIds)].filter((id) => !room.memberIds.includes(id));
    if (room.memberIds.length + newIds.length > MAX_GROUP_MEMBERS) {
      throw AppError.badRequest(`A group room can have at most ${MAX_GROUP_MEMBERS} members`);
    }

    const updated = newIds.length === 0 ? room : await this.rooms.addMembers(roomId, newIds);
    if (updated === undefined) throw AppError.notFound(`Chat room ${roomId} not found`);
    logger.info("Chat members added", { roomId, added: newIds.length, actorId: actor.id });
    return toChatRoomResponse(updated, await this.messages.lastSequence(roomId));
  }

  /** Throws the same 403 for "no such room" and "not a member". Returns the room otherwise. */
  async requireMember(roomId: string, user: Pick<AuthenticatedUser, "id">): Promise<ChatRoomEntity> {
    const room = await this.rooms.findById(roomId);
    if (room === undefined || !room.memberIds.includes(user.id)) throw notAMember();
    return room;
  }

  /** Every user who shares at least one room with `userId` (the audience for their presence). */
  async roomMatesOf(userId: string): Promise<Set<string>> {
    const mates = new Set<string>();
    for (const room of await this.rooms.findAllForMember(userId)) {
      for (const memberId of room.memberIds) if (memberId !== userId) mates.add(memberId);
    }
    return mates;
  }

  // -------------------------------------------------------------------------
  // Messages
  // -------------------------------------------------------------------------

  /** Idempotent: the same (room, sender, clientMessageId) always returns the original message. */
  async sendMessage(input: SendMessageInput, sender: AuthenticatedUser): Promise<SendMessageResult> {
    await this.requireMember(input.roomId, sender);
    const { message, created } = await this.messages.append({
      roomId: input.roomId,
      senderId: sender.id,
      clientMessageId: input.clientMessageId,
      text: input.text,
      createdAt: this.now().toISOString(),
    });
    if (created) {
      // IDs and sizes only: the text is never logged.
      logger.info("Chat message stored", { roomId: message.roomId, messageId: message.id, sequence: message.sequence, senderId: sender.id });
    }
    return { message: toChatMessageResponse(message), created };
  }

  async findSentMessage(roomId: string, senderId: string, clientMessageId: string): Promise<ChatMessageResponseDto | undefined> {
    const message = await this.messages.findByClientMessageId(roomId, senderId, clientMessageId);
    return message === undefined ? undefined : toChatMessageResponse(message);
  }

  /** Cursor-based history; members only. Items are always oldest first. */
  async getHistory(roomId: string, query: HistoryQueryDto, actor: AuthenticatedUser): Promise<ChatHistoryResponseDto> {
    await this.requireMember(roomId, actor);
    const { afterSequence, beforeSequence, limit } = query;
    // Fetch one extra row to learn whether another page exists, without a COUNT query.
    let page: ChatMessageEntity[];
    let hasMore: boolean;
    let nextCursor: ChatHistoryResponseDto["nextCursor"] = null;

    if (afterSequence !== undefined) {
      const rows = await this.messages.findAfter(roomId, afterSequence, limit + 1);
      hasMore = rows.length > limit;
      page = rows.slice(0, limit);
      const newest = page.at(-1);
      if (hasMore && newest !== undefined) nextCursor = { afterSequence: newest.sequence };
    } else {
      const rows = await this.messages.findBefore(roomId, beforeSequence, limit + 1);
      hasMore = rows.length > limit;
      page = hasMore ? rows.slice(1) : rows;
      const oldest = page[0];
      if (hasMore && oldest !== undefined) nextCursor = { beforeSequence: oldest.sequence };
    }

    return {
      items: page.map(toChatMessageResponse),
      hasMore,
      nextCursor,
      lastSequence: await this.messages.lastSequence(roomId),
    };
  }

  /** For resume: everything after `afterSequence`, unless more than `max` were missed. */
  async getMissedMessages(roomId: string, afterSequence: number, max: number): Promise<MissedMessages> {
    const rows = await this.messages.findAfter(roomId, afterSequence, max + 1);
    if (rows.length > max) return { messages: [], tooMany: true };
    return { messages: rows.map(toChatMessageResponse), tooMany: false };
  }

  lastSequence(roomId: string): Promise<number> {
    return this.messages.lastSequence(roomId);
  }
}

function notAMember(): AppError {
  return AppError.forbidden("You are not a member of this chat room");
}
