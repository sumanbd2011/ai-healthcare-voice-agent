import { Router, type RequestHandler } from "express";

import { ROLES } from "../../interfaces/auth.interface.js";
import { authorize } from "../../middleware/auth.middleware.js";
import { methodNotAllowed, requireJsonBody } from "../../middleware/http-semantics.middleware.js";
import { validateRequest } from "../../middleware/validate-request.middleware.js";
import { createAppointmentController } from "./appointment.controller.js";
import type { AppointmentService } from "./appointment.service.js";
import {
  appointmentIdRequest,
  bookAppointmentRequest,
  listAppointmentsRequest,
  rescheduleRequest,
  slotsRequest,
} from "./appointment.schemas.js";

/**
 * /api/v1/appointments. Every response is `Cache-Control: no-store`.
 *
 *   Method  Path            Roles                                     Success
 *   GET     /               any role (doctor/patient: only their own)  200 + pagination
 *   POST    /               staff, admin, patient (own record)         201 + Location + ETag (Idempotency-Key required)
 *   GET     /:id            any role (doctor/patient: only their own)  200 + ETag
 *   PATCH   /:id            staff, admin, patient (own)                200 + ETag (If-Match REQUIRED → 428)
 *   POST    /:id/cancel     any role (doctor/patient: only their own)  200 (idempotent)
 */
export function createAppointmentRouter(service: AppointmentService, authenticate: RequestHandler): Router {
  const router = Router();
  const controller = createAppointmentController(service);
  const anyRole = authorize(...ROLES);
  const bookers = authorize("staff", "admin", "patient");

  router.use(authenticate);

  router
    .route("/")
    .get(anyRole, validateRequest(listAppointmentsRequest), controller.list)
    .post(bookers, requireJsonBody, validateRequest(bookAppointmentRequest), controller.book)
    .all(methodNotAllowed(["GET", "HEAD", "POST"]));

  router
    .route("/:id")
    .get(anyRole, validateRequest(appointmentIdRequest), controller.getById)
    .patch(bookers, requireJsonBody, validateRequest(rescheduleRequest), controller.reschedule)
    .all(methodNotAllowed(["GET", "HEAD", "PATCH"]));

  router
    .route("/:id/cancel")
    .post(anyRole, validateRequest(appointmentIdRequest), controller.cancel)
    .all(methodNotAllowed(["POST"]));

  return router;
}

/** GET /api/v1/doctors/:id/slots (any role). Mounted before the doctors router; auth per route. */
export function createDoctorSlotsRouter(service: AppointmentService, authenticate: RequestHandler): Router {
  const router = Router();
  const controller = createAppointmentController(service);

  router
    .route("/:id/slots")
    .all(authenticate)
    .get(authorize(...ROLES), validateRequest(slotsRequest), controller.slots)
    .all(methodNotAllowed(["GET", "HEAD"]));

  return router;
}
