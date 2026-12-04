import { Router, type RequestHandler } from "express";

import { authorize } from "../../middleware/auth.middleware.js";
import { methodNotAllowed, requireJsonBody } from "../../middleware/http-semantics.middleware.js";
import { validateRequest } from "../../middleware/validate-request.middleware.js";
import { createPatientController } from "./patient.controller.js";
import type { PatientService } from "./patient.service.js";
import {
  accessLogRequest,
  createPatientRequest,
  listPatientsRequest,
  lookupPatientsRequest,
  patchPatientRequest,
  patientIdRequest,
  revealRequest,
} from "./patient.schemas.js";

/**
 * /api/v1/patients. Every response is masked and `Cache-Control: no-store`.
 *
 *   Method  Path                 Roles                           Success
 *   GET     /                    staff, admin                    200 + pagination
 *   POST    /                    staff, admin                    201 + Location + ETag
 *   GET     /lookup?phone=       staff, admin                    200 (all matches)
 *   GET     /me                  patient                         200 + ETag
 *   GET     /:id                 staff, admin, patient (own),    200 + ETag
 *                                doctor (their patients)
 *   PATCH   /:id                 staff, admin                    200 + ETag (If-Match)
 *   DELETE  /:id                 admin                           204 (If-Match)
 *   POST    /:id/reveal          staff, admin, patient (own),    200 (audited)
 *                                doctor (their patients)
 *   GET     /:id/access-log      admin                           200 + pagination
 *
 * A doctor's "own patients" = patients with a booked appointment with them (checked in the service).
 * The fixed paths (/lookup, /me) are registered before /:id.
 */
export function createPatientRouter(service: PatientService, authenticate: RequestHandler): Router {
  const router = Router();
  const controller = createPatientController(service);
  const staff = authorize("staff", "admin");
  const careTeam = authorize("staff", "admin", "patient", "doctor");
  const adminOnly = authorize("admin");

  router.use(authenticate);

  router
    .route("/")
    .get(staff, validateRequest(listPatientsRequest), controller.list)
    .post(staff, requireJsonBody, validateRequest(createPatientRequest), controller.create)
    .all(methodNotAllowed(["GET", "HEAD", "POST"]));

  router
    .route("/lookup")
    .get(staff, validateRequest(lookupPatientsRequest), controller.lookup)
    .all(methodNotAllowed(["GET", "HEAD"]));

  router
    .route("/me")
    .get(authorize("patient"), controller.mine)
    .all(methodNotAllowed(["GET", "HEAD"]));

  router
    .route("/:id")
    .get(careTeam, validateRequest(patientIdRequest), controller.getById)
    .patch(staff, requireJsonBody, validateRequest(patchPatientRequest), controller.update)
    .delete(adminOnly, validateRequest(patientIdRequest), controller.remove)
    .all(methodNotAllowed(["GET", "HEAD", "PATCH", "DELETE"]));

  router
    .route("/:id/reveal")
    .post(careTeam, requireJsonBody, validateRequest(revealRequest), controller.reveal)
    .all(methodNotAllowed(["POST"]));

  router
    .route("/:id/access-log")
    .get(adminOnly, validateRequest(accessLogRequest), controller.accessLog)
    .all(methodNotAllowed(["GET", "HEAD"]));

  return router;
}
