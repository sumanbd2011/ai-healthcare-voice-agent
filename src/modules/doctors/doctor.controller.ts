import type { Request, Response } from "express";

import { API_PREFIX } from "../../constants/app.js";
import { HTTP_STATUS } from "../../constants/http-status.js";
import type { AuthenticatedUser } from "../../interfaces/auth.interface.js";
import { getValidated } from "../../middleware/validate-request.middleware.js";
import { sendNoContent, sendPaginated, sendSuccess } from "../../utils/api-response.js";
import { AppError } from "../../utils/app-error.js";
import { parseIfMatch, toEtag, type IfMatch } from "../../utils/conditional-request.js";
import type { DoctorService, VersionedDoctor } from "./doctor.service.js";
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

/** Optional `If-Match` header (optimistic concurrency). Absent → no precondition. */
function ifMatch(req: Request): IfMatch | undefined {
  return parseIfMatch(req.get("If-Match"));
}

/** Sets the ETag (the record's version) and returns the DTO to send. */
function withEtag(res: Response, { doctor, version }: VersionedDoctor) {
  res.setHeader("ETag", toEtag(version));
  return doctor;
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

    /** GET /doctors/:id → 200 + ETag, or 404 */
    async getById(req: Request, res: Response): Promise<void> {
      const { params } = getValidated(req, doctorIdRequest);
      const doctor = withEtag(res, await service.getById(params.id, currentUser(req)));
      sendSuccess(res, doctor, { message: "Doctor retrieved" });
    },

    /** POST /doctors → 201 Created + Location + ETag */
    async create(req: Request, res: Response): Promise<void> {
      const { body } = getValidated(req, createDoctorRequest);
      const doctor = withEtag(res, await service.create(body, currentUser(req)));
      res.location(`${API_PREFIX}/doctors/${doctor.id}`);
      sendSuccess(res, doctor, { message: "Doctor created", statusCode: HTTP_STATUS.CREATED });
    },

    /** PUT /doctors/:id → 200 + ETag (full replacement); 412 if If-Match is stale */
    async replace(req: Request, res: Response): Promise<void> {
      const { params, body } = getValidated(req, replaceDoctorRequest);
      const doctor = withEtag(res, await service.replace(params.id, body, currentUser(req), ifMatch(req)));
      sendSuccess(res, doctor, { message: "Doctor replaced" });
    },

    /** PATCH /doctors/:id → 200 + ETag (partial update); 412 if If-Match is stale */
    async update(req: Request, res: Response): Promise<void> {
      const { params, body } = getValidated(req, patchDoctorRequest);
      const doctor = withEtag(res, await service.update(params.id, body, currentUser(req), ifMatch(req)));
      sendSuccess(res, doctor, { message: "Doctor updated" });
    },

    /** DELETE /doctors/:id → 204 No Content; 412 if If-Match is stale */
    async remove(req: Request, res: Response): Promise<void> {
      const { params } = getValidated(req, doctorIdRequest);
      await service.delete(params.id, currentUser(req), ifMatch(req));
      sendNoContent(res);
    },
  };
}
