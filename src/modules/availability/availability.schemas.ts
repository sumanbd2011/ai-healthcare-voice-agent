import { z } from "zod";

import type { RequestSchemas } from "../../middleware/validate-request.middleware.js";
import { uuidParamsSchema } from "../../utils/common-schemas.js";
import { SLOT_MINUTES } from "./availability.repository.js";
import { DAYS_OF_WEEK, minutesOfDay, toUtcString } from "./clinic-time.js";

/** Single source of truth for availability DTOs: validation, DTO types and the OpenAPI document. */

export const MAX_WEEKLY_INTERVALS = 50;
export const MAX_AVAILABILITY_DAYS = 31;
export const DEFAULT_AVAILABILITY_DAYS = 7;
/** Longest single time-off range (a sabbatical); longer absences are several ranges. */
export const MAX_TIME_OFF_DAYS = 366;

const HH_MM = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const localTime = z
  .string()
  .regex(HH_MM, "time must be HH:MM (24-hour), e.g. 09:00")
  // Zod still runs refinements after a failed regex, so only parse values that matched it.
  .refine((value) => !HH_MM.test(value) || minutesOfDay(value) % 5 === 0, { message: "time must be on a 5-minute boundary" })
  .meta({ example: "09:00" });

export const weeklyHoursSchema = z
  .strictObject({
    day: z.enum(DAYS_OF_WEEK),
    start: localTime.describe("Local start time in the clinic's time zone"),
    end: localTime.describe("Local end time (exclusive), same day, after start").meta({ example: "17:00" }),
  })
  .meta({ id: "WeeklyHours" });

/**
 * PUT body: the WHOLE weekly schedule (PUT replaces). Rules checked together, so every problem is
 * reported at once: end after start, at least one slot long, and no two intervals of a day overlap.
 */
export const putScheduleBodySchema = z
  .strictObject({
    slotMinutes: z.literal(SLOT_MINUTES).describe("Appointment slot length in minutes"),
    weeklyHours: z
      .array(weeklyHoursSchema)
      .max(MAX_WEEKLY_INTERVALS)
      .describe("Working intervals per weekday, in local clinic time. Empty = not working."),
  })
  .superRefine((value, ctx) => {
    value.weeklyHours.forEach((hours, index) => {
      if (!HH_MM.test(hours.start) || !HH_MM.test(hours.end)) return;
      const length = minutesOfDay(hours.end) - minutesOfDay(hours.start);
      if (length <= 0) {
        ctx.addIssue({ code: "custom", path: ["weeklyHours", index, "end"], message: "end must be after start (no overnight intervals)" });
      } else if (length < value.slotMinutes) {
        ctx.addIssue({ code: "custom", path: ["weeklyHours", index], message: `interval must be at least one slot (${value.slotMinutes} min) long` });
      }
    });
    for (const day of DAYS_OF_WEEK) {
      const ofDay = value.weeklyHours
        .map((hours, index) => ({ ...hours, index }))
        .filter((hours) => hours.day === day && HH_MM.test(hours.start) && HH_MM.test(hours.end))
        .sort((a, b) => a.start.localeCompare(b.start));
      for (let i = 1; i < ofDay.length; i += 1) {
        const previous = ofDay[i - 1];
        const current = ofDay[i];
        // Touching intervals (12:00 end, 12:00 start) are fine; overlapping ones are not.
        if (previous !== undefined && current !== undefined && current.start < previous.end) {
          ctx.addIssue({ code: "custom", path: ["weeklyHours", current.index], message: `overlaps another ${day} interval` });
        }
      }
    }
  })
  .meta({ id: "PutDoctorScheduleRequest" });

/** An exact instant WITH its offset ("2026-03-09T09:00:00-04:00" or "...Z"), normalized to UTC. */
export const instantSchema = z.iso
  .datetime({ offset: true })
  .transform((value) => toUtcString(Temporal.Instant.from(value)))
  .meta({ example: "2026-12-24T09:00:00+06:00" });

export const createTimeOffBodySchema = z
  .strictObject({
    startsAt: instantSchema.describe("Start (inclusive), ISO 8601 with offset or Z"),
    endsAt: instantSchema.describe("End (exclusive), ISO 8601 with offset or Z"),
    reason: z.string().trim().min(1).max(200).nullable().default(null).describe("Optional, shown only to staff, admins and the doctor"),
  })
  .superRefine((value, ctx) => {
    const lengthMs = Date.parse(value.endsAt) - Date.parse(value.startsAt);
    if (lengthMs <= 0) {
      ctx.addIssue({ code: "custom", path: ["endsAt"], message: "endsAt must be after startsAt" });
    } else if (lengthMs > MAX_TIME_OFF_DAYS * 24 * 60 * 60 * 1000) {
      ctx.addIssue({ code: "custom", path: ["endsAt"], message: `a time-off range can be at most ${MAX_TIME_OFF_DAYS} days` });
    }
  })
  .meta({ id: "CreateTimeOffRequest" });

export const intervalsQuerySchema = z.object({
  from: z.iso.date().optional().describe("First local date (YYYY-MM-DD) in the clinic's time zone. Default: today there."),
  days: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_AVAILABILITY_DAYS)
    .default(DEFAULT_AVAILABILITY_DAYS)
    .describe(`Number of local days (maximum ${MAX_AVAILABILITY_DAYS})`),
});

export const timeOffParamsSchema = uuidParamsSchema.extend({
  timeOffId: z.guid({ message: "timeOffId must be a valid UUID" }).describe("Time-off identifier"),
});

// ----- Responses -----

export const clinicSettingsResponseSchema = z
  .object({
    timeZone: z.string().describe("IANA time zone (CLINIC_TIMEZONE)").meta({ example: "Asia/Dhaka" }),
    now: z.iso.datetime().describe("Current instant, UTC"),
    localNow: z.string().describe("Current local time with offset").meta({ example: "2026-12-03T15:04:05+06:00" }),
    today: z.iso.date().describe("Today's date in the clinic"),
    utcOffset: z.string().describe("Current offset from UTC").meta({ example: "+06:00" }),
  })
  .meta({ id: "ClinicSettingsResponse" });

export const doctorScheduleResponseSchema = z
  .object({
    doctorId: z.guid(),
    timeZone: z.string().describe("The zone weeklyHours are in"),
    slotMinutes: z.literal(SLOT_MINUTES),
    weeklyHours: z.array(weeklyHoursSchema),
    version: z.string().nullable().describe("Same as the ETag; null when no schedule was saved yet (defaults shown)"),
    updatedAt: z.iso.datetime().nullable(),
  })
  .meta({ id: "DoctorScheduleResponse" });

export const timeOffResponseSchema = z
  .object({
    id: z.guid(),
    doctorId: z.guid(),
    startsAt: z.iso.datetime().describe("UTC"),
    endsAt: z.iso.datetime().describe("UTC, exclusive"),
    localStartsAt: z.string().describe("Clinic local time with offset"),
    localEndsAt: z.string(),
    reason: z.string().nullable().describe("null when there is none, or when the caller may not see it"),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: "TimeOffResponse" });

export const workingIntervalResponseSchema = z
  .object({
    date: z.iso.date().describe("Local date the interval belongs to"),
    startsAt: z.iso.datetime().describe("UTC"),
    endsAt: z.iso.datetime().describe("UTC, exclusive"),
    localStartsAt: z.string().meta({ example: "2026-03-09T09:00:00-04:00" }),
    localEndsAt: z.string(),
  })
  .meta({ id: "WorkingInterval" });

export const availabilityIntervalsResponseSchema = z
  .object({
    doctorId: z.guid(),
    timeZone: z.string(),
    slotMinutes: z.literal(SLOT_MINUTES),
    from: z.iso.date(),
    days: z.int(),
    workingIntervals: z.array(workingIntervalResponseSchema).describe("Weekly hours minus time-off, in time order"),
    timeOff: z.array(timeOffResponseSchema).describe("Time-off overlapping the window"),
  })
  .meta({ id: "AvailabilityIntervalsResponse" });

export type PutScheduleDto = z.output<typeof putScheduleBodySchema>;
export type CreateTimeOffDto = z.output<typeof createTimeOffBodySchema>;
export type IntervalsQueryDto = z.output<typeof intervalsQuerySchema>;
export type ClinicSettingsDto = z.output<typeof clinicSettingsResponseSchema>;
export type DoctorScheduleResponseDto = z.output<typeof doctorScheduleResponseSchema>;
export type TimeOffResponseDto = z.output<typeof timeOffResponseSchema>;
export type AvailabilityIntervalsDto = z.output<typeof availabilityIntervalsResponseSchema>;

export const doctorAvailabilityRequest = { params: uuidParamsSchema } satisfies RequestSchemas;
export const putScheduleRequest = { params: uuidParamsSchema, body: putScheduleBodySchema } satisfies RequestSchemas;
export const intervalsRequest = { params: uuidParamsSchema, query: intervalsQuerySchema } satisfies RequestSchemas;
export const createTimeOffRequest = { params: uuidParamsSchema, body: createTimeOffBodySchema } satisfies RequestSchemas;
export const deleteTimeOffRequest = { params: timeOffParamsSchema } satisfies RequestSchemas;
