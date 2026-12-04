import { z } from "zod";

import { ROLES } from "../../interfaces/auth.interface.js";
import type { RequestSchemas } from "../../middleware/validate-request.middleware.js";
import { appointmentResponseSchema } from "../appointments/appointment.schemas.js";
import { SLOT_MINUTES } from "../availability/availability.repository.js";
import { workingIntervalResponseSchema } from "../availability/availability.schemas.js";
import { SPECIALIZATIONS } from "../doctors/doctor.constants.js";

/** Most upcoming appointments shown on the dashboard. */
export const MAX_NEXT_APPOINTMENTS = 10;

export const meResponseSchema = z
  .object({
    id: z.string().describe("The signed-in user's ID"),
    roles: z.array(z.enum(ROLES)),
    timeZone: z.string().describe("The clinic's time zone: show every date in it, with its label"),
    patientId: z.guid().nullable().describe("The patient record linked to this login, if any"),
    doctorId: z.guid().nullable().describe("The doctor record of this login, if the user is a doctor"),
  })
  .meta({ id: "MeResponse" });

export const dashboardQuerySchema = z.object({
  date: z.iso.date().optional().describe("Local clinic date (YYYY-MM-DD). Default: today in the clinic."),
});

export const workingDoctorSchema = z
  .object({
    doctorId: z.guid(),
    firstName: z.string(),
    lastName: z.string(),
    specialization: z.enum(SPECIALIZATIONS),
    slotMinutes: z.literal(SLOT_MINUTES),
    workingIntervals: z.array(workingIntervalResponseSchema).describe("That day's hours minus time-off"),
    bookedCount: z.int().describe("Booked appointments that day"),
  })
  .meta({ id: "WorkingDoctor" });

export const dashboardSummaryResponseSchema = z
  .object({
    scope: z.enum(["clinic", "doctor"]).describe("doctor = only the signed-in doctor's data"),
    timeZone: z.string(),
    date: z.iso.date().describe("The local date summarized"),
    startsAt: z.iso.datetime().describe("Local midnight of that date, in UTC"),
    endsAt: z.iso.datetime().describe("The next local midnight, in UTC (23 or 25 h later on DST days)"),
    appointments: z.object({
      total: z.int(),
      booked: z.int(),
      cancelled: z.int(),
    }),
    nextAppointments: z
      .array(appointmentResponseSchema)
      .describe(`Up to ${MAX_NEXT_APPOINTMENTS} booked appointments of that date that have not started yet, soonest first`),
    doctorsWorkingToday: z.array(workingDoctorSchema).describe("Doctors with working hours that date, by last name"),
  })
  .meta({ id: "DashboardSummaryResponse" });

export type MeDto = z.output<typeof meResponseSchema>;
export type DashboardQueryDto = z.output<typeof dashboardQuerySchema>;
export type DashboardSummaryDto = z.output<typeof dashboardSummaryResponseSchema>;

export const dashboardSummaryRequest = { query: dashboardQuerySchema } satisfies RequestSchemas;
