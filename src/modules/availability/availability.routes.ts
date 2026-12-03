import { Router, type RequestHandler } from "express";

import { ROLES } from "../../interfaces/auth.interface.js";
import { authorize } from "../../middleware/auth.middleware.js";
import { methodNotAllowed, requireJsonBody } from "../../middleware/http-semantics.middleware.js";
import { validateRequest } from "../../middleware/validate-request.middleware.js";
import { createAvailabilityController } from "./availability.controller.js";
import type { AvailabilityService } from "./availability.service.js";
import {
  createTimeOffRequest,
  deleteTimeOffRequest,
  doctorAvailabilityRequest,
  intervalsRequest,
  putScheduleRequest,
} from "./availability.schemas.js";

/**
 * Availability sub-resources of /api/v1/doctors. Mounted BEFORE the doctors router; it only
 * matches these paths, so authentication is attached per route (not router-wide), and
 * /doctors and /doctors/:id fall through untouched.
 *
 *   Method  Path                                   Roles                              Success
 *   GET     /:id/availability                      any role                           200 (+ ETag once saved)
 *   PUT     /:id/availability                      staff, admin, doctor (own)         200 + ETag (If-Match)
 *   GET     /:id/availability/intervals?from&days  any role                           200
 *   POST    /:id/time-off                          staff, admin, doctor (own)         201 + Location
 *   DELETE  /:id/time-off/:timeOffId               staff, admin, doctor (own)         204
 */
export function createAvailabilityRouter(service: AvailabilityService, authenticate: RequestHandler): Router {
  const router = Router();
  const controller = createAvailabilityController(service);
  const anyRole = authorize(...ROLES);
  // "(own)" is checked in the service: the role check only says doctors MAY write.
  const managers = authorize("staff", "admin", "doctor");

  router
    .route("/:id/availability")
    .all(authenticate)
    .get(anyRole, validateRequest(doctorAvailabilityRequest), controller.getSchedule)
    .put(managers, requireJsonBody, validateRequest(putScheduleRequest), controller.replaceSchedule)
    .all(methodNotAllowed(["GET", "HEAD", "PUT"]));

  router
    .route("/:id/availability/intervals")
    .all(authenticate)
    .get(anyRole, validateRequest(intervalsRequest), controller.intervals)
    .all(methodNotAllowed(["GET", "HEAD"]));

  router
    .route("/:id/time-off")
    .all(authenticate)
    .post(managers, requireJsonBody, validateRequest(createTimeOffRequest), controller.addTimeOff)
    .all(methodNotAllowed(["POST"]));

  router
    .route("/:id/time-off/:timeOffId")
    .all(authenticate)
    .delete(managers, validateRequest(deleteTimeOffRequest), controller.deleteTimeOff)
    .all(methodNotAllowed(["DELETE"]));

  return router;
}

/** /api/v1/settings: GET /clinic (any signed-in role): the clinic's time zone and local "now". */
export function createSettingsRouter(service: AvailabilityService, authenticate: RequestHandler): Router {
  const router = Router();
  const controller = createAvailabilityController(service);

  router
    .route("/clinic")
    .all(authenticate)
    .get(authorize(...ROLES), controller.clinicSettings)
    .all(methodNotAllowed(["GET", "HEAD"]));

  return router;
}
