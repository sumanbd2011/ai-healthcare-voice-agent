import { z } from "zod";

import type { RequestSchemas } from "../../middleware/validate-request.middleware.js";
import { paginationQueryShape, SORT_ORDERS, uuidParamsSchema } from "../../utils/common-schemas.js";
import { instantSchema } from "../availability/availability.schemas.js";
import { SLOT_MINUTES } from "../availability/availability.repository.js";
import { APPOINTMENT_STATUSES } from "./appointment.repository.js";

/** Single source of truth for appointment DTOs: validation, DTO types and the OpenAPI document. */

export const DEFAULT_APPOINTMENT_PAGE_SIZE = 20;
export const MAX_APPOINTMENT_PAGE_SIZE = 100;
export const MAX_SLOT_DAYS = 31;
export const DEFAULT_SLOT_DAYS = 7;
export const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";

/** Idempotency-Key header: 1-100 safe characters, e.g. a UUID the client generates per booking attempt. */
export const idempotencyKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9_.:-]{1,100}$/, "Idempotency-Key must be 1-100 letters, digits, _ . : or -");

export const bookAppointmentBodySchema = z
  .strictObject({
    doctorId: z.guid().describe("The doctor"),
    patientId: z.guid().describe("The patient (patients may only book for their own record)"),
    startsAt: instantSchema.describe("A slot start from GET /doctors/{id}/slots (ISO 8601 with offset or Z)"),
    reason: z.string().trim().min(1).max(500).nullable().default(null).describe("Reason for the visit. PHI: never logged."),
  })
  .meta({ id: "BookAppointmentRequest" });

export const rescheduleBodySchema = z
  .strictObject({
    startsAt: instantSchema.describe("The new slot start (same doctor)"),
  })
  .meta({ id: "RescheduleAppointmentRequest" });

export const listAppointmentsQuerySchema = z.object({
  ...paginationQueryShape({ defaultPageSize: DEFAULT_APPOINTMENT_PAGE_SIZE, maxPageSize: MAX_APPOINTMENT_PAGE_SIZE }),
  doctorId: z.guid().optional().describe("Only this doctor's appointments (doctors: always their own)"),
  patientId: z.guid().optional().describe("Only this patient's appointments (patients: always their own)"),
  status: z.enum(APPOINTMENT_STATUSES).optional(),
  from: instantSchema.optional().describe("Appointments starting at or after this instant"),
  to: instantSchema.optional().describe("Appointments starting before this instant"),
  sortOrder: z.enum(SORT_ORDERS).default("asc").describe("By start time"),
});

export const slotsQuerySchema = z.object({
  from: z.iso.date().optional().describe("First local date (clinic zone). Default: today there."),
  to: z.iso.date().optional().describe(`Last local date, inclusive (at most ${MAX_SLOT_DAYS} days). Default: from + 6 days.`),
});

// ----- Responses -----

export const appointmentResponseSchema = z
  .object({
    id: z.guid(),
    doctorId: z.guid(),
    patientId: z.guid(),
    startsAt: z.iso.datetime().describe("UTC"),
    endsAt: z.iso.datetime().describe("UTC, exclusive"),
    localStartsAt: z.string().describe("Clinic local time with offset").meta({ example: "2030-01-07T09:00:00+06:00" }),
    localEndsAt: z.string(),
    status: z.enum(APPOINTMENT_STATUSES),
    reason: z.string().nullable().describe("Reason for the visit (PHI)"),
    createdBy: z.string(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    cancelledAt: z.iso.datetime().nullable(),
    cancelledBy: z.string().nullable(),
  })
  .meta({ id: "AppointmentResponse" });

export const slotResponseSchema = z
  .object({
    date: z.iso.date().describe("Local date"),
    startsAt: z.iso.datetime().describe("UTC: send this (or localStartsAt) as startsAt to book"),
    endsAt: z.iso.datetime(),
    localStartsAt: z.string(),
    localEndsAt: z.string(),
  })
  .meta({ id: "Slot" });

export const slotsResponseSchema = z
  .object({
    doctorId: z.guid(),
    timeZone: z.string(),
    slotMinutes: z.literal(SLOT_MINUTES),
    from: z.iso.date(),
    to: z.iso.date(),
    slots: z.array(slotResponseSchema).describe("Free, future slots in time order"),
  })
  .meta({ id: "SlotsResponse" });

export type BookAppointmentDto = z.output<typeof bookAppointmentBodySchema>;
export type RescheduleDto = z.output<typeof rescheduleBodySchema>;
export type ListAppointmentsQueryDto = z.output<typeof listAppointmentsQuerySchema>;
export type SlotsQueryDto = z.output<typeof slotsQuerySchema>;
export type AppointmentResponseDto = z.output<typeof appointmentResponseSchema>;
export type SlotsResponseDto = z.output<typeof slotsResponseSchema>;

export const bookAppointmentRequest = { body: bookAppointmentBodySchema } satisfies RequestSchemas;
export const listAppointmentsRequest = { query: listAppointmentsQuerySchema } satisfies RequestSchemas;
export const appointmentIdRequest = { params: uuidParamsSchema } satisfies RequestSchemas;
export const rescheduleRequest = { params: uuidParamsSchema, body: rescheduleBodySchema } satisfies RequestSchemas;
export const slotsRequest = { params: uuidParamsSchema, query: slotsQuerySchema } satisfies RequestSchemas;
