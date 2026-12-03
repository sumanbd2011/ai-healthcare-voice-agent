import type { Request, Response } from "express";

import { API_PREFIX } from "../../constants/app.js";
import { HTTP_STATUS } from "../../constants/http-status.js";
import type { AuthenticatedUser } from "../../interfaces/auth.interface.js";
import { getValidated } from "../../middleware/validate-request.middleware.js";
import { sendPaginated, sendSuccess } from "../../utils/api-response.js";
import { AppError } from "../../utils/app-error.js";
import type { ChatService } from "./chat.service.js";
import { addMembersRequest, createRoomRequest, historyRequest, listRoomsRequest, roomIdRequest } from "./chat.schemas.js";

function currentUser(req: Request): AuthenticatedUser {
  if (req.auth === undefined) throw AppError.unauthorized();
  return req.auth;
}

/** HTTP layer only: validated input → service → status code. */
export function createChatController(service: ChatService) {
  return {
    /** POST /chat/rooms → 201 + Location */
    async createRoom(req: Request, res: Response): Promise<void> {
      const { body } = getValidated(req, createRoomRequest);
      const room = await service.createRoom(body, currentUser(req));
      res.location(`${API_PREFIX}/chat/rooms/${room.id}`);
      sendSuccess(res, room, { message: "Chat room created", statusCode: HTTP_STATUS.CREATED });
    },

    /** GET /chat/rooms → 200 + pagination (only the caller's rooms) */
    async listRooms(req: Request, res: Response): Promise<void> {
      const { query } = getValidated(req, listRoomsRequest);
      const { items, pagination } = await service.listRooms(query, currentUser(req));
      sendPaginated(res, items, pagination, "Chat rooms retrieved");
    },

    /** GET /chat/rooms/:id → 200, or 403 for non-members */
    async getRoom(req: Request, res: Response): Promise<void> {
      const { params } = getValidated(req, roomIdRequest);
      sendSuccess(res, await service.getRoom(params.id, currentUser(req)), { message: "Chat room retrieved" });
    },

    /** POST /chat/rooms/:id/members → 200 with the updated room */
    async addMembers(req: Request, res: Response): Promise<void> {
      const { params, body } = getValidated(req, addMembersRequest);
      sendSuccess(res, await service.addMembers(params.id, body, currentUser(req)), { message: "Members added" });
    },

    /** GET /chat/rooms/:id/messages?afterSequence=|beforeSequence=&limit= → 200 */
    async history(req: Request, res: Response): Promise<void> {
      const { params, query } = getValidated(req, historyRequest);
      sendSuccess(res, await service.getHistory(params.id, query, currentUser(req)), { message: "Messages retrieved" });
    },
  };
}
