import { Router, type RequestHandler } from "express";

import { ROLES } from "../../interfaces/auth.interface.js";
import { authorize } from "../../middleware/auth.middleware.js";
import { methodNotAllowed, requireJsonBody } from "../../middleware/http-semantics.middleware.js";
import { validateRequest } from "../../middleware/validate-request.middleware.js";
import { createChatController } from "./chat.controller.js";
import type { ChatService } from "./chat.service.js";
import { addMembersRequest, createRoomRequest, historyRequest, listRoomsRequest, roomIdRequest } from "./chat.schemas.js";

/**
 * /api/v1/chat (any authenticated role; membership rules live in ChatService)
 *
 *   Method  Path                     Success
 *   POST    /rooms                   201 + Location
 *   GET     /rooms                   200 + pagination (caller's rooms)
 *   GET     /rooms/:id               200 (members)
 *   POST    /rooms/:id/members       200 (members of a group room, or admin)
 *   GET     /rooms/:id/messages      200 (members; cursor: afterSequence | beforeSequence, limit ≤ 100)
 */
export function createChatRouter(service: ChatService, authenticate: RequestHandler): Router {
  const router = Router();
  const controller = createChatController(service);

  router.use(authenticate, authorize(...ROLES));

  router
    .route("/rooms")
    .get(validateRequest(listRoomsRequest), controller.listRooms)
    .post(requireJsonBody, validateRequest(createRoomRequest), controller.createRoom)
    .all(methodNotAllowed(["GET", "HEAD", "POST"]));

  router
    .route("/rooms/:id")
    .get(validateRequest(roomIdRequest), controller.getRoom)
    .all(methodNotAllowed(["GET", "HEAD"]));

  router
    .route("/rooms/:id/members")
    .post(requireJsonBody, validateRequest(addMembersRequest), controller.addMembers)
    .all(methodNotAllowed(["POST"]));

  router
    .route("/rooms/:id/messages")
    .get(validateRequest(historyRequest), controller.history)
    .all(methodNotAllowed(["GET", "HEAD"]));

  return router;
}
