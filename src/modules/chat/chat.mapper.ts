import type { ChatMessageEntity, ChatRoomEntity } from "./chat.entity.js";
import type { ChatMessageResponseDto, ChatRoomResponseDto } from "./chat.schemas.js";

/** Entity → DTO by explicit field copying, so a future internal column can't leak. */
export function toChatRoomResponse(entity: ChatRoomEntity, lastSequence: number): ChatRoomResponseDto {
  return {
    id: entity.id,
    name: entity.name,
    type: entity.type,
    memberIds: [...entity.memberIds],
    createdBy: entity.createdBy,
    createdAt: entity.createdAt,
    lastSequence,
  };
}

export function toChatMessageResponse(entity: ChatMessageEntity): ChatMessageResponseDto {
  return {
    id: entity.id,
    roomId: entity.roomId,
    senderId: entity.senderId,
    clientMessageId: entity.clientMessageId,
    sequence: entity.sequence,
    text: entity.text,
    createdAt: entity.createdAt,
  };
}
