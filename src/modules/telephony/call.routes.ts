import { Router, type Request, type RequestHandler, type Response } from "express";

import { authorize } from "../../middleware/auth.middleware.js";
import { methodNotAllowed } from "../../middleware/http-semantics.middleware.js";
import { getValidated, validateRequest } from "../../middleware/validate-request.middleware.js";
import { sendPaginated, sendSuccess } from "../../utils/api-response.js";
import type { CallService } from "./call.service.js";
import { callIdRequest, listCallsRequest } from "./call.schemas.js";

/**
 * /api/v1/calls: staff and admins only (receptionists watch live calls and history).
 * Phone numbers are always masked; every response is `Cache-Control: no-store` (call metadata is PHI).
 *
 *   GET /        ?state=active|ended&status&patientId&startedFrom&startedTo&page&pageSize&sortOrder
 *   GET /:id
 */
export function createCallRouter(service: CallService, authenticate: RequestHandler): Router {
  const router = Router();
  const staff = authorize("staff", "admin");
  router.use(authenticate);

  router
    .route("/")
    .get(staff, validateRequest(listCallsRequest), async (req: Request, res: Response) => {
      const { query } = getValidated(req, listCallsRequest);
      const { items, pagination } = await service.list(query);
      res.setHeader("Cache-Control", "no-store");
      sendPaginated(res, items, pagination, "Calls retrieved");
    })
    .all(methodNotAllowed(["GET", "HEAD"]));

  router
    .route("/:id")
    .get(staff, validateRequest(callIdRequest), async (req: Request, res: Response) => {
      const { params } = getValidated(req, callIdRequest);
      const call = await service.getById(params.id);
      res.setHeader("Cache-Control", "no-store");
      sendSuccess(res, call, { message: "Call retrieved" });
    })
    .all(methodNotAllowed(["GET", "HEAD"]));

  return router;
}
