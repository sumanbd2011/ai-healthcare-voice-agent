import { Router, type RequestHandler } from "express";

import { ROLES } from "../../interfaces/auth.interface.js";
import { authorize } from "../../middleware/auth.middleware.js";
import { methodNotAllowed, requireJsonBody } from "../../middleware/http-semantics.middleware.js";
import { validateRequest } from "../../middleware/validate-request.middleware.js";
import { createDoctorController } from "./doctor.controller.js";
import type { DoctorService } from "./doctor.service.js";
import {
  createDoctorRequest,
  doctorIdRequest,
  listDoctorsRequest,
  patchDoctorRequest,
  replaceDoctorRequest,
} from "./doctor.schemas.js";

/**
 * /api/v1/doctors
 *
 * Every route runs: authenticate → authorize(roles) → [requireJsonBody] → validateRequest → controller
 *
 *   Method  Path   Roles                    Success
 *   GET     /      any role                 200 + pagination
 *   POST    /      admin                    201 + Location
 *   GET     /:id   any role                 200
 *   PUT     /:id   admin                    200
 *   PATCH   /:id   admin, doctor (own)      200
 *   DELETE  /:id   admin                    204
 */
export function createDoctorRouter(service: DoctorService, authenticate: RequestHandler): Router {
  const router = Router();
  const controller = createDoctorController(service);
  const anyRole = authorize(...ROLES);
  const adminOnly = authorize("admin");

  router.use(authenticate);

  router
    .route("/")
    .get(anyRole, validateRequest(listDoctorsRequest), controller.list)
    .post(adminOnly, requireJsonBody, validateRequest(createDoctorRequest), controller.create)
    .all(methodNotAllowed(["GET", "HEAD", "POST"]));

  router
    .route("/:id")
    .get(anyRole, validateRequest(doctorIdRequest), controller.getById)
    .put(adminOnly, requireJsonBody, validateRequest(replaceDoctorRequest), controller.replace)
    .patch(authorize("admin", "doctor"), requireJsonBody, validateRequest(patchDoctorRequest), controller.update)
    .delete(adminOnly, validateRequest(doctorIdRequest), controller.remove)
    .all(methodNotAllowed(["GET", "HEAD", "PUT", "PATCH", "DELETE"]));

  return router;
}
