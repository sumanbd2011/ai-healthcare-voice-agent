import type { Request, Response } from "express";

import { API_PREFIX } from "../../constants/app.js";
import { HTTP_STATUS } from "../../constants/http-status.js";
import type { AuthenticatedUser } from "../../interfaces/auth.interface.js";
import { getValidated } from "../../middleware/validate-request.middleware.js";
import { sendNoContent, sendPaginated, sendSuccess } from "../../utils/api-response.js";
import { AppError } from "../../utils/app-error.js";
import { parseIfMatch, toEtag } from "../../utils/conditional-request.js";
import type { PatientService, VersionedPatient } from "./patient.service.js";
import {
  accessLogRequest,
  createPatientRequest,
  listPatientsRequest,
  lookupPatientsRequest,
  patchPatientRequest,
  patientIdRequest,
  revealRequest,
} from "./patient.schemas.js";

function currentUser(req: Request): AuthenticatedUser {
  if (req.auth === undefined) throw AppError.unauthorized();
  return req.auth;
}

function withEtag(res: Response, { patient, version }: VersionedPatient) {
  res.setHeader("ETag", toEtag(version));
  return patient;
}

/**
 * Patient data must not be stored by browsers or shared caches (even masked, it is personal).
 * `no-store` on every patient response; the reveal response especially.
 */
function noStore(res: Response): void {
  res.setHeader("Cache-Control", "no-store");
}

/** HTTP layer only: validated input → service → status code. */
export function createPatientController(service: PatientService) {
  return {
    /** GET /patients → 200 + page (masked) */
    async list(req: Request, res: Response): Promise<void> {
      const { query } = getValidated(req, listPatientsRequest);
      const { items, pagination } = await service.list(query);
      noStore(res);
      sendPaginated(res, items, pagination, "Patients retrieved");
    },

    /** GET /patients/lookup?phone= → 200 + every match (masked) */
    async lookup(req: Request, res: Response): Promise<void> {
      const { query } = getValidated(req, lookupPatientsRequest);
      const items = await service.lookupByPhone(query.phone, currentUser(req));
      noStore(res);
      sendSuccess(res, items, { message: items.length === 0 ? "No patient with this phone" : "Patients found" });
    },

    /** GET /patients/me → the caller's own record */
    async mine(req: Request, res: Response): Promise<void> {
      const patient = withEtag(res, await service.getMine(currentUser(req)));
      noStore(res);
      sendSuccess(res, patient, { message: "Patient retrieved" });
    },

    /** GET /patients/:id → 200 + ETag (masked) */
    async getById(req: Request, res: Response): Promise<void> {
      const { params } = getValidated(req, patientIdRequest);
      const patient = withEtag(res, await service.getById(params.id, currentUser(req)));
      noStore(res);
      sendSuccess(res, patient, { message: "Patient retrieved" });
    },

    /** POST /patients → 201 + Location + ETag */
    async create(req: Request, res: Response): Promise<void> {
      const { body } = getValidated(req, createPatientRequest);
      const patient = withEtag(res, await service.create(body, currentUser(req)));
      res.location(`${API_PREFIX}/patients/${patient.id}`);
      noStore(res);
      sendSuccess(res, patient, { message: "Patient created", statusCode: HTTP_STATUS.CREATED });
    },

    /** PATCH /patients/:id → 200 + ETag; 412 if If-Match is stale */
    async update(req: Request, res: Response): Promise<void> {
      const { params, body } = getValidated(req, patchPatientRequest);
      const patient = withEtag(res, await service.update(params.id, body, currentUser(req), parseIfMatch(req.get("If-Match"))));
      noStore(res);
      sendSuccess(res, patient, { message: "Patient updated" });
    },

    /** DELETE /patients/:id → 204 */
    async remove(req: Request, res: Response): Promise<void> {
      const { params } = getValidated(req, patientIdRequest);
      await service.delete(params.id, currentUser(req), parseIfMatch(req.get("If-Match")));
      sendNoContent(res);
    },

    /** POST /patients/:id/reveal → 200 { field, value } (audited) */
    async reveal(req: Request, res: Response): Promise<void> {
      const { params, body } = getValidated(req, revealRequest);
      const revealed = await service.reveal(params.id, body.field, currentUser(req));
      noStore(res);
      sendSuccess(res, revealed, { message: "Field revealed; this access was recorded" });
    },

    /** GET /patients/:id/access-log → 200 + page (newest first) */
    async accessLog(req: Request, res: Response): Promise<void> {
      const { params, query } = getValidated(req, accessLogRequest);
      const { items, pagination } = await service.accessHistory(params.id, query);
      noStore(res);
      sendPaginated(res, items, pagination, "PHI access history retrieved");
    },
  };
}
