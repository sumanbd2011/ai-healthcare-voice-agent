import type { Request, Response } from "express";

import { API_PREFIX } from "../../constants/app.js";
import { HTTP_STATUS } from "../../constants/http-status.js";
import type { AuthenticatedUser } from "../../interfaces/auth.interface.js";
import { getValidated } from "../../middleware/validate-request.middleware.js";
import { sendPaginated, sendSuccess } from "../../utils/api-response.js";
import { AppError } from "../../utils/app-error.js";
import { parseIfMatch, toEtag } from "../../utils/conditional-request.js";
import type { AppointmentService, VersionedAppointment } from "./appointment.service.js";
import {
  appointmentIdRequest,
  bookAppointmentRequest,
  IDEMPOTENCY_KEY_HEADER,
  idempotencyKeySchema,
  listAppointmentsRequest,
  rescheduleRequest,
  slotsRequest,
} from "./appointment.schemas.js";

/** Response header on a replayed POST: "this is the answer to your earlier request". */
export const IDEMPOTENT_REPLAYED_HEADER = "Idempotent-Replayed";

function currentUser(req: Request): AuthenticatedUser {
  if (req.auth === undefined) throw AppError.unauthorized();
  return req.auth;
}

/** Appointments link a patient to a doctor and may carry a reason: personal data, never cached. */
function withHeaders(res: Response, { appointment, version }: VersionedAppointment) {
  res.setHeader("ETag", toEtag(version));
  res.setHeader("Cache-Control", "no-store");
  return appointment;
}

function idempotencyKeyOf(req: Request): string {
  const header = req.get(IDEMPOTENCY_KEY_HEADER);
  if (header === undefined) {
    throw AppError.badRequest(`${IDEMPOTENCY_KEY_HEADER} header is required: send a new unique value (e.g. a UUID) per booking`);
  }
  const parsed = idempotencyKeySchema.safeParse(header);
  if (!parsed.success) throw AppError.badRequest(parsed.error.issues[0]?.message ?? `Invalid ${IDEMPOTENCY_KEY_HEADER}`);
  return parsed.data;
}

/** HTTP layer only: validated input → service → status code. */
export function createAppointmentController(service: AppointmentService) {
  return {
    /** GET /doctors/:id/slots?from&to → free future slots */
    async slots(req: Request, res: Response): Promise<void> {
      const { params, query } = getValidated(req, slotsRequest);
      sendSuccess(res, await service.freeSlots(params.id, query), { message: "Free slots calculated" });
    },

    /** POST /appointments (Idempotency-Key) → 201 + Location + ETag; a retry → the same 201 + Idempotent-Replayed */
    async book(req: Request, res: Response): Promise<void> {
      const key = idempotencyKeyOf(req);
      const { body } = getValidated(req, bookAppointmentRequest);
      const result = await service.book(body, key, currentUser(req));
      const appointment = withHeaders(res, result);
      if (result.replayed) res.setHeader(IDEMPOTENT_REPLAYED_HEADER, "true");
      res.location(`${API_PREFIX}/appointments/${appointment.id}`);
      sendSuccess(res, appointment, {
        message: result.replayed ? "Appointment already booked by this request" : "Appointment booked",
        statusCode: HTTP_STATUS.CREATED,
      });
    },

    /** GET /appointments → 200 + page */
    async list(req: Request, res: Response): Promise<void> {
      const { query } = getValidated(req, listAppointmentsRequest);
      const { items, pagination } = await service.list(query, currentUser(req));
      res.setHeader("Cache-Control", "no-store");
      sendPaginated(res, items, pagination, "Appointments retrieved");
    },

    /** GET /appointments/:id → 200 + ETag */
    async getById(req: Request, res: Response): Promise<void> {
      const { params } = getValidated(req, appointmentIdRequest);
      sendSuccess(res, withHeaders(res, await service.getById(params.id, currentUser(req))), { message: "Appointment retrieved" });
    },

    /** PATCH /appointments/:id {startsAt} → 200 + ETag; If-Match required (428), stale → 412 */
    async reschedule(req: Request, res: Response): Promise<void> {
      const { params, body } = getValidated(req, rescheduleRequest);
      const result = await service.reschedule(params.id, body, currentUser(req), parseIfMatch(req.get("If-Match")));
      sendSuccess(res, withHeaders(res, result), { message: "Appointment rescheduled" });
    },

    /** POST /appointments/:id/cancel → 200 (also when already cancelled) */
    async cancel(req: Request, res: Response): Promise<void> {
      const { params } = getValidated(req, appointmentIdRequest);
      const result = await service.cancel(params.id, currentUser(req), parseIfMatch(req.get("If-Match")));
      sendSuccess(res, withHeaders(res, result), { message: "Appointment cancelled" });
    },
  };
}
