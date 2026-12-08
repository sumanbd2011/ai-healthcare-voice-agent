import { Router, type Request, type RequestHandler, type Response } from "express";

import { authorize } from "../../middleware/auth.middleware.js";
import { methodNotAllowed } from "../../middleware/http-semantics.middleware.js";
import { getValidated, validateRequest } from "../../middleware/validate-request.middleware.js";
import { sendPaginated, sendSuccess } from "../../utils/api-response.js";
import { AppError } from "../../utils/app-error.js";
import type { CallService } from "./call.service.js";
import { callIdRequest, listCallsRequest } from "./call.schemas.js";
import { transcriptRequest } from "./transcripts/transcript.schemas.js";
import type { TranscriptService } from "./transcripts/transcript.service.js";

/**
 * /api/v1/calls: staff and admins only (receptionists watch live calls and history).
 * Phone numbers are always masked; every response is `Cache-Control: no-store` (call metadata is PHI).
 *
 *   GET /        ?state=active|ended&status&patientId&startedFrom&startedTo&page&pageSize&sortOrder
 *   GET /:id
 *   GET /:id/transcript  ?afterSequence&limit   (PHI: every read is audited first, fail closed)
 */
export function createCallRouter(service: CallService, transcripts: TranscriptService, authenticate: RequestHandler): Router {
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

  router
    .route("/:id/transcript")
    .get(staff, validateRequest(transcriptRequest), async (req: Request, res: Response) => {
      const { params, query } = getValidated(req, transcriptRequest);
      if (req.auth === undefined) throw AppError.unauthorized();
      const transcript = await transcripts.read(params.id, query, req.auth);
      res.setHeader("Cache-Control", "no-store");
      sendSuccess(res, transcript, { message: "Transcript retrieved" });
    })
    .all(methodNotAllowed(["GET", "HEAD"]));

  return router;
}
