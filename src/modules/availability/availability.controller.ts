import type { Request, Response } from "express";

import { API_PREFIX } from "../../constants/app.js";
import { HTTP_STATUS } from "../../constants/http-status.js";
import type { AuthenticatedUser } from "../../interfaces/auth.interface.js";
import { getValidated } from "../../middleware/validate-request.middleware.js";
import { sendNoContent, sendSuccess } from "../../utils/api-response.js";
import { AppError } from "../../utils/app-error.js";
import { parseIfMatch, parseIfNoneMatch, toEtag, writePrecondition } from "../../utils/conditional-request.js";
import type { AvailabilityService, VersionedSchedule } from "./availability.service.js";
import {
  createTimeOffRequest,
  deleteTimeOffRequest,
  doctorAvailabilityRequest,
  intervalsRequest,
  putScheduleRequest,
} from "./availability.schemas.js";

function currentUser(req: Request): AuthenticatedUser {
  if (req.auth === undefined) throw AppError.unauthorized();
  return req.auth;
}

function withEtag(res: Response, { schedule, version }: VersionedSchedule) {
  if (version !== undefined) res.setHeader("ETag", toEtag(version));
  return schedule;
}

/** HTTP layer only: validated input → service → status code. */
export function createAvailabilityController(service: AvailabilityService) {
  return {
    /** GET /settings/clinic */
    clinicSettings(_req: Request, res: Response): void {
      sendSuccess(res, service.clinicSettings(), { message: "Clinic settings retrieved" });
    },

    /** GET /doctors/:id/availability → the weekly schedule + ETag (defaults, no ETag, if none saved) */
    async getSchedule(req: Request, res: Response): Promise<void> {
      const { params } = getValidated(req, doctorAvailabilityRequest);
      const schedule = withEtag(res, await service.getSchedule(params.id));
      sendSuccess(res, schedule, { message: "Doctor schedule retrieved" });
    },

    /** PUT /doctors/:id/availability → 200 + ETag; 412 if If-Match is stale or If-None-Match: * finds a saved one */
    async replaceSchedule(req: Request, res: Response): Promise<void> {
      const { params, body } = getValidated(req, putScheduleRequest);
      const precondition = writePrecondition(parseIfMatch(req.get("If-Match")), parseIfNoneMatch(req.get("If-None-Match")));
      const schedule = withEtag(res, await service.replaceSchedule(params.id, body, currentUser(req), precondition));
      sendSuccess(res, schedule, { message: "Doctor schedule saved" });
    },

    /** GET /doctors/:id/availability/intervals?from=&days= → working intervals minus time-off */
    async intervals(req: Request, res: Response): Promise<void> {
      const { params, query } = getValidated(req, intervalsRequest);
      const intervals = await service.getIntervals(params.id, query, currentUser(req));
      sendSuccess(res, intervals, { message: "Working intervals calculated" });
    },

    /** POST /doctors/:id/time-off → 201 */
    async addTimeOff(req: Request, res: Response): Promise<void> {
      const { params, body } = getValidated(req, createTimeOffRequest);
      const timeOff = await service.addTimeOff(params.id, body, currentUser(req));
      res.location(`${API_PREFIX}/doctors/${timeOff.doctorId}/time-off/${timeOff.id}`);
      sendSuccess(res, timeOff, { message: "Time-off added", statusCode: HTTP_STATUS.CREATED });
    },

    /** DELETE /doctors/:id/time-off/:timeOffId → 204 */
    async deleteTimeOff(req: Request, res: Response): Promise<void> {
      const { params } = getValidated(req, deleteTimeOffRequest);
      await service.deleteTimeOff(params.id, params.timeOffId, currentUser(req));
      sendNoContent(res);
    },
  };
}
