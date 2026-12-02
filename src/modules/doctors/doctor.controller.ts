import type { Request, Response } from "express";

import { API_PREFIX } from "../../constants/app.js";
import { HTTP_STATUS } from "../../constants/http-status.js";
import type { AuthenticatedUser } from "../../interfaces/auth.interface.js";
import { getValidated } from "../../middleware/validate-request.middleware.js";
import { sendNoContent, sendPaginated, sendSuccess } from "../../utils/api-response.js";
import { AppError } from "../../utils/app-error.js";
import type { DoctorService } from "./doctor.service.js";
import {
  createDoctorRequest,
  doctorIdRequest,
  listDoctorsRequest,
  patchDoctorRequest,
  replaceDoctorRequest,
} from "./doctor.schemas.js";

/** `authenticate` runs before every doctor route, so a missing user is a wiring bug. */
function currentUser(req: Request): AuthenticatedUser {
  if (req.auth === undefined) throw AppError.unauthorized();
  return req.auth;
}

/**
 * HTTP layer only: read validated input → call the service → send the right status.
 * No business rules live here.
 */
export function createDoctorController(service: DoctorService) {
  return {
    /** GET /doctors → 200 + one page */
    async list(req: Request, res: Response): Promise<void> {
      const { query } = getValidated(req, listDoctorsRequest);
      const { items, pagination } = await service.list(query, currentUser(req));
      sendPaginated(res, items, pagination, "Doctors retrieved");
    },

    /** GET /doctors/:id → 200, or 404 */
    async getById(req: Request, res: Response): Promise<void> {
      const { params } = getValidated(req, doctorIdRequest);
      sendSuccess(res, await service.getById(params.id, currentUser(req)), { message: "Doctor retrieved" });
    },

    /** POST /doctors → 201 Created + Location header pointing at the new resource */
    async create(req: Request, res: Response): Promise<void> {
      const { body } = getValidated(req, createDoctorRequest);
      const doctor = await service.create(body, currentUser(req));
      res.location(`${API_PREFIX}/doctors/${doctor.id}`);
      sendSuccess(res, doctor, { message: "Doctor created", statusCode: HTTP_STATUS.CREATED });
    },

    /** PUT /doctors/:id → 200 (full replacement) */
    async replace(req: Request, res: Response): Promise<void> {
      const { params, body } = getValidated(req, replaceDoctorRequest);
      sendSuccess(res, await service.replace(params.id, body, currentUser(req)), { message: "Doctor replaced" });
    },

    /** PATCH /doctors/:id → 200 (partial update) */
    async update(req: Request, res: Response): Promise<void> {
      const { params, body } = getValidated(req, patchDoctorRequest);
      sendSuccess(res, await service.update(params.id, body, currentUser(req)), { message: "Doctor updated" });
    },

    /** DELETE /doctors/:id → 204 No Content */
    async remove(req: Request, res: Response): Promise<void> {
      const { params } = getValidated(req, doctorIdRequest);
      await service.delete(params.id, currentUser(req));
      sendNoContent(res);
    },
  };
}
