import type { AuthenticatedUser } from "../../interfaces/auth.interface.js";
import { RangeOverlapError, VersionMismatchError } from "../../repositories/repository-errors.js";
import { AppError } from "../../utils/app-error.js";
import type { WritePrecondition } from "../../utils/conditional-request.js";
import { logger } from "../../utils/logger.js";
import type { DoctorRepository } from "../doctors/doctor.repository.js";
import {
  DEFAULT_SLOT_MINUTES,
  type AvailabilityRepository,
  type DoctorScheduleEntity,
  type TimeOffEntity,
} from "./availability.repository.js";
import type {
  AvailabilityIntervalsDto,
  ClinicSettingsDto,
  CreateTimeOffDto,
  DoctorScheduleResponseDto,
  IntervalsQueryDto,
  PutScheduleDto,
  TimeOffResponseDto,
} from "./availability.schemas.js";
import { expandWeeklyHours, subtractRanges, todayIn, toLocalString, toUtcString } from "./clinic-time.js";

export interface VersionedSchedule {
  schedule: DoctorScheduleResponseDto;
  /** undefined while the doctor has no saved schedule (no ETag then). */
  version: string | undefined;
}

const STALE_MESSAGE = "The schedule was changed by someone else. Reload it and try again.";

/**
 * Doctor availability: weekly hours (local clinic time) + time-off (UTC ranges).
 *
 * Access (the router lets any signed-in role READ; this class checks who may WRITE):
 *   admin, staff     every doctor
 *   doctor           only their own (actor.id = doctor id)
 * Time-off reasons can be private ("medical leave"), so only those same people see them.
 *
 * Time: the weekly rules are expanded per local date in the clinic's zone (clinic-time.ts),
 * so DST changes move the UTC times, never the local ones. Everything stored is UTC.
 */
export class AvailabilityService {
  private readonly doctors: DoctorRepository;
  private readonly availability: AvailabilityRepository;
  private readonly timeZone: string;
  private readonly now: () => Date;

  constructor(doctors: DoctorRepository, availability: AvailabilityRepository, timeZone: string, now: () => Date = () => new Date()) {
    this.doctors = doctors;
    this.availability = availability;
    this.timeZone = timeZone;
    this.now = now;
  }

  /** GET /settings/clinic: the zone and "now" as the clinic sees it. */
  clinicSettings(): ClinicSettingsDto {
    const instant = Temporal.Instant.fromEpochMilliseconds(this.now().getTime());
    const local = instant.toZonedDateTimeISO(this.timeZone);
    return {
      timeZone: this.timeZone,
      now: toUtcString(instant),
      localNow: toLocalString(instant, this.timeZone),
      today: local.toPlainDate().toString(),
      utcOffset: local.offset,
    };
  }

  async getSchedule(doctorId: string): Promise<VersionedSchedule> {
    await this.findDoctorOrThrow(doctorId);
    const schedule = await this.availability.findSchedule(doctorId);
    return { schedule: this.toScheduleResponse(doctorId, schedule), version: schedule?.version };
  }

  /**
   * `precondition` (checked atomically by the repository): If-Match (a version list, or `*` = only
   * if a schedule exists) or If-None-Match: * (only if none exists yet: two people saving a doctor's
   * FIRST schedule at once → one 200, one 412). Failed → 412.
   */
  async replaceSchedule(
    doctorId: string,
    input: PutScheduleDto,
    actor: AuthenticatedUser,
    precondition?: WritePrecondition,
  ): Promise<VersionedSchedule> {
    this.assertCanManage(doctorId, actor);
    await this.findDoctorOrThrow(doctorId);
    let saved: DoctorScheduleEntity | undefined;
    try {
      saved = await this.availability.saveSchedule(
        doctorId,
        { slotMinutes: input.slotMinutes, weeklyHours: input.weeklyHours, updatedAt: this.now().toISOString() },
        precondition,
      );
    } catch (error) {
      if (error instanceof VersionMismatchError) throw AppError.preconditionFailed(STALE_MESSAGE);
      throw error;
    }
    if (saved === undefined) throw this.doctorNotFound();
    logger.info("Doctor schedule replaced", { doctorId: saved.doctorId, actorId: actor.id, intervals: saved.weeklyHours.length });
    return { schedule: this.toScheduleResponse(doctorId, saved), version: saved.version };
  }

  /** Working intervals for `days` local dates from `from` (default: today in the clinic), minus time-off. */
  async getIntervals(doctorId: string, query: IntervalsQueryDto, actor: AuthenticatedUser): Promise<AvailabilityIntervalsDto> {
    await this.findDoctorOrThrow(doctorId);
    const from = query.from === undefined ? todayIn(this.timeZone, this.now()) : Temporal.PlainDate.from(query.from);
    // The window is whole LOCAL days: from local midnight to local midnight `days` later (23 or 25 h days included).
    const windowStart = from.toZonedDateTime({ timeZone: this.timeZone }).toInstant();
    const windowEnd = from.add({ days: query.days }).toZonedDateTime({ timeZone: this.timeZone }).toInstant();

    const [schedule, timeOff] = await Promise.all([
      this.availability.findSchedule(doctorId),
      this.availability.listTimeOff(doctorId, toUtcString(windowStart), toUtcString(windowEnd)),
    ]);
    const working = subtractRanges(
      expandWeeklyHours(schedule?.weeklyHours ?? [], this.timeZone, from, query.days),
      timeOff.map((entry) => ({ startsAt: Temporal.Instant.from(entry.startsAt), endsAt: Temporal.Instant.from(entry.endsAt) })),
    );
    const showReasons = this.canManage(doctorId, actor);
    return {
      doctorId: doctorId.toLowerCase(),
      timeZone: this.timeZone,
      slotMinutes: schedule?.slotMinutes ?? DEFAULT_SLOT_MINUTES,
      from: from.toString(),
      days: query.days,
      workingIntervals: working.map((interval) => ({
        date: interval.date,
        startsAt: toUtcString(interval.startsAt),
        endsAt: toUtcString(interval.endsAt),
        localStartsAt: toLocalString(interval.startsAt, this.timeZone),
        localEndsAt: toLocalString(interval.endsAt, this.timeZone),
      })),
      timeOff: timeOff.map((entry) => this.toTimeOffResponse(entry, showReasons)),
    };
  }

  async addTimeOff(doctorId: string, input: CreateTimeOffDto, actor: AuthenticatedUser): Promise<TimeOffResponseDto> {
    this.assertCanManage(doctorId, actor);
    await this.findDoctorOrThrow(doctorId);
    const now = this.now();
    if (Date.parse(input.endsAt) <= now.getTime()) {
      throw AppError.validation("Time-off must end in the future", {
        issues: [{ location: "body", field: "endsAt", message: "endsAt must be in the future", code: "custom" }],
      });
    }
    let created: TimeOffEntity | undefined;
    try {
      created = await this.availability.addTimeOff({
        doctorId,
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        reason: input.reason,
        createdBy: actor.id,
        createdAt: now.toISOString(),
      });
    } catch (error) {
      if (error instanceof RangeOverlapError) {
        throw AppError.conflict("This time-off overlaps an existing one of the same doctor", {
          conflictingTimeOffId: error.conflictingId,
        });
      }
      throw error;
    }
    if (created === undefined) throw this.doctorNotFound();
    logger.info("Doctor time-off added", { doctorId: created.doctorId, timeOffId: created.id, actorId: actor.id });
    return this.toTimeOffResponse(created, true);
  }

  async deleteTimeOff(doctorId: string, timeOffId: string, actor: AuthenticatedUser): Promise<void> {
    this.assertCanManage(doctorId, actor);
    if (!(await this.availability.deleteTimeOff(doctorId, timeOffId))) throw AppError.notFound("Time-off not found");
    logger.info("Doctor time-off deleted", { doctorId: doctorId.toLowerCase(), timeOffId: timeOffId.toLowerCase(), actorId: actor.id });
  }

  private canManage(doctorId: string, actor: AuthenticatedUser): boolean {
    if (actor.roles.includes("admin") || actor.roles.includes("staff")) return true;
    return actor.roles.includes("doctor") && actor.id.toLowerCase() === doctorId.toLowerCase();
  }

  private assertCanManage(doctorId: string, actor: AuthenticatedUser): void {
    if (!this.canManage(doctorId, actor)) throw AppError.forbidden("Only staff, admins or the doctor themself can change availability");
  }

  private async findDoctorOrThrow(doctorId: string): Promise<void> {
    if ((await this.doctors.findById(doctorId)) === undefined) throw this.doctorNotFound();
  }

  private doctorNotFound(): AppError {
    return AppError.notFound("Doctor not found");
  }

  private toScheduleResponse(doctorId: string, schedule: DoctorScheduleEntity | undefined): DoctorScheduleResponseDto {
    return {
      doctorId: doctorId.toLowerCase(),
      timeZone: this.timeZone,
      slotMinutes: schedule?.slotMinutes ?? DEFAULT_SLOT_MINUTES,
      weeklyHours: schedule === undefined ? [] : schedule.weeklyHours.map(({ day, start, end }) => ({ day, start, end })),
      version: schedule?.version ?? null,
      updatedAt: schedule?.updatedAt ?? null,
    };
  }

  private toTimeOffResponse(entry: TimeOffEntity, showReason: boolean): TimeOffResponseDto {
    return {
      id: entry.id,
      doctorId: entry.doctorId,
      startsAt: entry.startsAt,
      endsAt: entry.endsAt,
      localStartsAt: toLocalString(Temporal.Instant.from(entry.startsAt), this.timeZone),
      localEndsAt: toLocalString(Temporal.Instant.from(entry.endsAt), this.timeZone),
      reason: showReason ? entry.reason : null,
      createdAt: entry.createdAt,
    };
  }
}
