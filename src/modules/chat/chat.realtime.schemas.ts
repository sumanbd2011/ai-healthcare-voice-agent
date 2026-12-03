import { z } from "zod";

import type { ErrorPayload } from "../realtime/realtime.schemas.js";
import { clientMessageIdSchema, messageTextSchema, type ChatMessageResponseDto } from "./chat.schemas.js";

/**
 * Chat messages on the existing realtime protocol ({ type, id?, payload }).
 * Registered on the MessageRouter like any other type; the core is unchanged.
 */

const messageId = z
  .string()
  .regex(/^[A-Za-z0-9_.:-]{1,64}$/, "id must be 1-64 letters, digits or _ . : -")
  .optional();

// z.guid(), not z.uuid(): SQL Server room IDs (NEWSEQUENTIALID) have no RFC version digit.
const roomId = z.guid({ message: "roomId must be a valid UUID" });

// ---------------------------------------------------------------------------
// Client → server
// ---------------------------------------------------------------------------

export const chatJoinMessageSchema = z.strictObject({
  type: z.literal("chat.join"),
  id: messageId,
  payload: z.strictObject({
    roomId,
    /** The newest sequence the client already has. Messages after it are replayed (resume). */
    lastSequence: z.int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  }),
});

export const chatLeaveMessageSchema = z.strictObject({
  type: z.literal("chat.leave"),
  id: messageId,
  payload: z.strictObject({ roomId }),
});

export const chatSendMessageSchema = z.strictObject({
  type: z.literal("chat.send"),
  id: messageId,
  payload: z.strictObject({ roomId, clientMessageId: clientMessageIdSchema, text: messageTextSchema }),
});

export const chatTypingMessageSchema = z.strictObject({
  type: z.literal("chat.typing"),
  id: messageId,
  payload: z.strictObject({ roomId }),
});

// ---------------------------------------------------------------------------
// Server → client
// ---------------------------------------------------------------------------

export type PresenceStatus = "online" | "offline";

export type ResumeResult =
  /** Missed messages follow as chat.message events with `replay: true`, oldest first. */
  | { status: "replayed"; count: number }
  /** Too many to replay over the socket: page through REST history from `afterSequence`. */
  | { status: "too_many"; afterSequence: number; historyPath: string };

export interface ChatJoinedPayload {
  roomId: string;
  name: string;
  lastSequence: number;
  members: { userId: string; online: boolean }[];
  /** null when the client sent no lastSequence. */
  resume: ResumeResult | null;
}

export type ChatServerMessage =
  | { type: "chat.joined"; id?: string; payload: ChatJoinedPayload }
  | { type: "chat.left"; id?: string; payload: { roomId: string } }
  | { type: "chat.message"; payload: ChatMessageResponseDto & { replay?: true } }
  | {
      type: "chat.ack";
      id?: string;
      payload: { roomId: string; clientMessageId: string; messageId: string; sequence: number; duplicate: boolean };
    }
  | { type: "chat.typing"; payload: { roomId: string; userId: string } }
  | { type: "presence.update"; payload: { userId: string; status: PresenceStatus; at: string } }
  | { type: "error"; id?: string; payload: ErrorPayload };
