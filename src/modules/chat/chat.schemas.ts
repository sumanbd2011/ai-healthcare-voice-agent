import { z } from "zod";

import type { RequestSchemas } from "../../middleware/validate-request.middleware.js";
import { paginationQueryShape, uuidParamsSchema } from "../../utils/common-schemas.js";
import {
  DEFAULT_HISTORY_LIMIT,
  DEFAULT_ROOMS_PAGE_SIZE,
  MAX_GROUP_MEMBERS,
  MAX_HISTORY_LIMIT,
  MAX_MEMBERS_PER_ADD,
  MAX_MESSAGE_TEXT_LENGTH,
  MAX_ROOM_NAME_LENGTH,
  MAX_ROOMS_PAGE_SIZE,
  ROOM_TYPES,
} from "./chat.constants.js";

/** Same format the auth provider accepts for user IDs. */
export const userIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, "user IDs are 1-64 letters, digits, '_' or '-'")
  .meta({ example: "patient-42" });

/** Client-generated, unique per sender and room. Retrying with the same value never duplicates a message. */
export const clientMessageIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_.:-]{1,64}$/, "clientMessageId must be 1-64 letters, digits or _ . : -")
  .describe("Idempotency key chosen by the client (e.g. a UUID)");

/** Trimmed, 1-2000 characters. */
export const messageTextSchema = z.string().trim().min(1).max(MAX_MESSAGE_TEXT_LENGTH);

const sequenceCursor = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

export const createRoomBodySchema = z
  .strictObject({
    name: z.string().trim().min(1).max(MAX_ROOM_NAME_LENGTH).meta({ example: "Care team: knee surgery" }),
    type: z.enum(ROOM_TYPES).describe("direct = exactly one other member; group = up to 50 members"),
    memberIds: z
      .array(userIdSchema)
      .max(MAX_GROUP_MEMBERS - 1)
      .default([])
      .describe("Other members. The creator is added automatically."),
  })
  .refine((body) => body.type !== "direct" || body.memberIds.length === 1, {
    message: "A direct room needs exactly one other member",
    path: ["memberIds"],
  })
  .meta({ id: "CreateChatRoomRequest" });

export const addMembersBodySchema = z
  .strictObject({ userIds: z.array(userIdSchema).min(1).max(MAX_MEMBERS_PER_ADD) })
  .meta({ id: "AddChatMembersRequest" });

export const listRoomsQuerySchema = z.object({
  ...paginationQueryShape({ defaultPageSize: DEFAULT_ROOMS_PAGE_SIZE, maxPageSize: MAX_ROOMS_PAGE_SIZE }),
});

export const historyQuerySchema = z
  .object({
    afterSequence: sequenceCursor.optional().describe("Newer messages: sequence > afterSequence (oldest first)"),
    beforeSequence: sequenceCursor.optional().describe("Older messages: sequence < beforeSequence (the newest of them)"),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(MAX_HISTORY_LIMIT)
      .default(DEFAULT_HISTORY_LIMIT)
      .describe(`Messages per page (maximum ${MAX_HISTORY_LIMIT})`),
  })
  .refine((query) => query.afterSequence === undefined || query.beforeSequence === undefined, {
    message: "Use afterSequence or beforeSequence, not both",
    path: ["beforeSequence"],
  });

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

export const chatRoomResponseSchema = z
  .object({
    id: z.guid(),
    name: z.string(),
    type: z.enum(ROOM_TYPES),
    memberIds: z.array(z.string()),
    createdBy: z.string(),
    createdAt: z.iso.datetime(),
    lastSequence: z.int().describe("Sequence of the newest message (0 = no messages yet)"),
  })
  .meta({ id: "ChatRoomResponse" });

export const chatMessageResponseSchema = z
  .object({
    id: z.guid(),
    roomId: z.guid(),
    senderId: z.string(),
    clientMessageId: z.string(),
    sequence: z.int(),
    text: z.string(),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: "ChatMessageResponse" });

export const chatHistoryResponseSchema = z
  .object({
    items: z.array(chatMessageResponseSchema).describe("Always oldest first"),
    hasMore: z.boolean().describe("More messages exist in the direction you paged"),
    nextCursor: z
      .union([z.object({ afterSequence: z.int() }), z.object({ beforeSequence: z.int() })])
      .nullable()
      .describe("Query parameters for the next page in the same direction (null = none)"),
    lastSequence: z.int().describe("Newest sequence in the room right now"),
  })
  .meta({ id: "ChatHistoryResponse" });

// ---------------------------------------------------------------------------
// DTO types
// ---------------------------------------------------------------------------

export type CreateRoomDto = z.output<typeof createRoomBodySchema>;
export type AddMembersDto = z.output<typeof addMembersBodySchema>;
export type ListRoomsQueryDto = z.output<typeof listRoomsQuerySchema>;
export type HistoryQueryDto = z.output<typeof historyQuerySchema>;
export type ChatRoomResponseDto = z.output<typeof chatRoomResponseSchema>;
export type ChatMessageResponseDto = z.output<typeof chatMessageResponseSchema>;
export type ChatHistoryResponseDto = z.output<typeof chatHistoryResponseSchema>;

// ---------------------------------------------------------------------------
// Per-route request schemas
// ---------------------------------------------------------------------------

export const listRoomsRequest = { query: listRoomsQuerySchema } satisfies RequestSchemas;
export const createRoomRequest = { body: createRoomBodySchema } satisfies RequestSchemas;
export const roomIdRequest = { params: uuidParamsSchema } satisfies RequestSchemas;
export const addMembersRequest = { params: uuidParamsSchema, body: addMembersBodySchema } satisfies RequestSchemas;
export const historyRequest = { params: uuidParamsSchema, query: historyQuerySchema } satisfies RequestSchemas;
