import { Router, type Request, type RequestHandler, type Response } from "express";

import type { AuthenticatedUser } from "../../interfaces/auth.interface.js";
import { ROLES } from "../../interfaces/auth.interface.js";
import { authorize } from "../../middleware/auth.middleware.js";
import { methodNotAllowed } from "../../middleware/http-semantics.middleware.js";
import { getValidated, validateRequest } from "../../middleware/validate-request.middleware.js";
import { sendSuccess } from "../../utils/api-response.js";
import { AppError } from "../../utils/app-error.js";
import type { DashboardService } from "./dashboard.service.js";
import { dashboardSummaryRequest } from "./dashboard.schemas.js";

function currentUser(req: Request): AuthenticatedUser {
  if (req.auth === undefined) throw AppError.unauthorized();
  return req.auth;
}

/** GET /api/v1/me (any signed-in role). */
export function createMeRouter(service: DashboardService, authenticate: RequestHandler): Router {
  const router = Router();
  router
    .route("/")
    .all(authenticate)
    .get(authorize(...ROLES), async (req: Request, res: Response) => {
      res.setHeader("Cache-Control", "no-store");
      sendSuccess(res, await service.me(currentUser(req)), { message: "Current user" });
    })
    .all(methodNotAllowed(["GET", "HEAD"]));
  return router;
}

/** GET /api/v1/dashboard/summary?date= (staff, admin: the clinic; doctor: their own day). */
export function createDashboardRouter(service: DashboardService, authenticate: RequestHandler): Router {
  const router = Router();
  router
    .route("/summary")
    .all(authenticate)
    .get(authorize("staff", "admin", "doctor"), validateRequest(dashboardSummaryRequest), async (req: Request, res: Response) => {
      const { query } = getValidated(req, dashboardSummaryRequest);
      res.setHeader("Cache-Control", "no-store");
      sendSuccess(res, await service.summary(query, currentUser(req)), { message: "Dashboard summary" });
    })
    .all(methodNotAllowed(["GET", "HEAD"]));
  return router;
}
