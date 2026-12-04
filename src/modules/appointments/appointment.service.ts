import { createHash } from "node:crypto";

import { ERROR_CODES } from "../../constants/error-codes.js";
import { HTTP_STATUS } from "../../constants/http-status.js";
import type { AuthenticatedUser } from "../../interfaces/auth.interface.js";
import {
  DuplicateKeyError,
  InvalidStateError,
  RangeOverlapError,
  VersionMismatchError,
} from "../../repositories/repository-errors.js";
import type { PaginationMeta } from "../../types/api-response.types.js";
import { AppError } from "../../utils/app-error.js";
import { expectedVersions, type IfMatch } from "../../utils/conditional-request.js";
import { logger } from "../../utils/logger.js";
import { buildPaginationMeta } from "../../utils/pagination.js";
import { DEFAULT_SLOT_MINUTES, type AvailabilityRepository, type SlotMinutes } from "../availability/availability.repository.js";
import {
  expandWeeklyHours,
  rangesOverlap,
  slotsOf,
  todayIn,
  toLocalString,
  toUtcString,
  type InstantRange,
  type WorkingInterval,
} from "../availability/clinic-time.js";
import type { DoctorRepository } from "../doctors/doctor.repository.js";
import type { PatientRepository } from "../patients/patient.repository.js";
import { toAppointmentResponse } from "./appointment.mapper.js";
import type { AppointmentEntity, AppointmentRepository } from "./appointment.repository.js";
import {
  DEFAULT_SLOT_DAYS,
  MAX_SLOT_DAYS,
  type AppointmentResponseDto,
  type BookAppointmentDto,
  type ListAppointmentsQueryDto,
  type RescheduleDto,
  type SlotsQueryDto,
  type SlotsResponseDto,
} from "./appointment.schemas.js";

export interface VersionedAppointment {
  appointment: AppointmentResponseDto;
  version: string;
}

export interface BookingResult extends VersionedAppointment {
  /** true = this was a retry of an earlier request with the same Idempotency-Key. */
  replayed: boolean;
}

export interface AppointmentServiceDeps {
  appointments: AppointmentRepository;
  availability: AvailabilityRepository;
  doctors: DoctorRepository;
  patients: PatientRepository;
  timeZone: string;
  now?: () => Date;
}

const STALE_MESSAGE = "The appointment was changed by someone else. Reload it and try again.";

function slotUnavailable(message = "This slot is no longer available. Pick another one."): AppError {
  return AppError.conflict(message, undefined, ERROR_CODES.SLOT_UNAVAILABLE);
}

function isPrivileged(actor: AuthenticatedUser): boolean {
  return actor.roles.includes("staff") || actor.roles.includes("admin");
}

/** SHA-256 of the normalized booking request: same key + same hash = a retry. */
function requestHashOf(body: BookAppointmentDto): string {
  const normalized = JSON.stringify([body.doctorId.toLowerCase(), body.patientId.toLowerCase(), body.startsAt, body.reason]);
  return createHash("sha256").update(normalized).digest("hex");
}

const instant = (value: string) => Temporal.Instant.from(value);

/**
 * Appointment rules.
 *
 * Slots: the doctor's weekly hours (local clinic time) cut into a FIXED grid of `slotMinutes`,
 * minus time-off, minus booked appointments, minus the past. A booking must start exactly on a
 * grid slot. The repository then books atomically (per-doctor lock + the database's filtered
 * unique index), so two requests can never both get one slot.
 *
 * Access (the router checks roles; this class checks WHICH appointment):
 *   staff, admin   everything
 *   patient        book/read/reschedule/cancel their own (patients.userId = login)
 *   doctor         read + cancel their own (doctorId = login); not book or reschedule
 * Not yours and missing get the same 403 for patients and doctors.
 */
export class AppointmentService {
  private readonly appointments: AppointmentRepository;
  private readonly availability: AvailabilityRepository;
  private readonly doctors: DoctorRepository;
  private readonly patients: PatientRepository;
  private readonly timeZone: string;
  private readonly now: () => Date;

  constructor(deps: AppointmentServiceDeps) {
    this.appointments = deps.appointments;
    this.availability = deps.availability;
    this.doctors = deps.doctors;
    this.patients = deps.patients;
    this.timeZone = deps.timeZone;
    this.now = deps.now ?? (() => new Date());
  }

  /** "Is this doctor treating this patient?" (used by the patient module for doctor access). */
  isTreatingDoctor = (doctorId: string, patientId: string): Promise<boolean> => this.appointments.hasBooked(doctorId, patientId);

  async freeSlots(doctorId: string, query: SlotsQueryDto): Promise<SlotsResponseDto> {
    await this.findDoctorOrThrow(doctorId);
    const from = query.from === undefined ? todayIn(this.timeZone, this.now()) : Temporal.PlainDate.from(query.from);
    const to = query.to === undefined ? from.add({ days: DEFAULT_SLOT_DAYS - 1 }) : Temporal.PlainDate.from(query.to);
    const days = from.until(to, { largestUnit: "days" }).days + 1;
    if (days < 1 || days > MAX_SLOT_DAYS) {
      throw AppError.validation(`to must be on or after from, at most ${MAX_SLOT_DAYS} days in total`, {
        issues: [{ location: "query", field: "to", message: `to must be on or after from, at most ${MAX_SLOT_DAYS} days in total`, code: "custom" }],
      });
    }
    const { slotMinutes, slots } = await this.availableSlots(doctorId, from, days);
    return {
      doctorId: doctorId.toLowerCase(),
      timeZone: this.timeZone,
      slotMinutes,
      from: from.toString(),
      to: to.toString(),
      slots: slots.map((slot) => ({
        date: slot.date,
        startsAt: toUtcString(slot.startsAt),
        endsAt: toUtcString(slot.endsAt),
        localStartsAt: toLocalString(slot.startsAt, this.timeZone),
        localEndsAt: toLocalString(slot.endsAt, this.timeZone),
      })),
    };
  }

  async book(body: BookAppointmentDto, idempotencyKey: string, actor: AuthenticatedUser): Promise<BookingResult> {
    const requestHash = requestHashOf(body);
    const earlier = await this.appointments.findByIdempotencyKey(actor.id, idempotencyKey);
    if (earlier !== undefined) return this.replay(earlier, requestHash);

    if (!isPrivileged(actor)) {
      const own = await this.patients.findByUserId(actor.id);
      if (own === undefined || own.id !== body.patientId.toLowerCase()) {
        throw AppError.forbidden("Patients can only book appointments for their own record");
      }
    } else if ((await this.patients.findById(body.patientId)) === undefined) {
      throw AppError.notFound("Patient not found");
    }
    await this.findDoctorOrThrow(body.doctorId);
    let slot: WorkingInterval;
    try {
      slot = await this.requireSlot(body.doctorId, instant(body.startsAt));
    } catch (error) {
      if (error instanceof AppError && error.code === ERROR_CODES.SLOT_UNAVAILABLE) return this.replayOrConflict(actor.id, idempotencyKey, requestHash);
      throw error;
    }

    const nowIso = this.now().toISOString();
    let booked: AppointmentEntity | undefined;
    try {
      booked = await this.appointments.book({
        doctorId: body.doctorId,
        patientId: body.patientId,
        startsAt: toUtcString(slot.startsAt),
        endsAt: toUtcString(slot.endsAt),
        reason: body.reason,
        createdBy: actor.id,
        idempotencyKey,
        requestHash,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    } catch (error) {
      if (error instanceof DuplicateKeyError && error.field === "idempotencyKey") {
        // The same key raced with itself: the other request won; answer like a retry.
        const winner = await this.appointments.findByIdempotencyKey(actor.id, idempotencyKey);
        if (winner !== undefined) return this.replay(winner, requestHash);
      }
      if (error instanceof RangeOverlapError || (error instanceof DuplicateKeyError && error.field === "startsAt")) {
        return this.replayOrConflict(actor.id, idempotencyKey, requestHash);
      }
      throw error;
    }
    if (booked === undefined) throw AppError.notFound("Doctor not found");
    logger.info("Appointment booked", { appointmentId: booked.id, doctorId: booked.doctorId, patientId: booked.patientId, actorId: actor.id });
    return { ...this.versioned(booked), replayed: false };
  }

  async getById(id: string, actor: AuthenticatedUser): Promise<VersionedAppointment> {
    return this.versioned(await this.readable(id, actor));
  }

  async list(query: ListAppointmentsQueryDto, actor: AuthenticatedUser): Promise<{ items: AppointmentResponseDto[]; pagination: PaginationMeta }> {
    let { doctorId, patientId } = query;
    if (!isPrivileged(actor)) {
      if (actor.roles.includes("doctor")) {
        if (doctorId !== undefined && doctorId.toLowerCase() !== actor.id.toLowerCase()) {
          throw AppError.forbidden("Doctors can only list their own appointments");
        }
        doctorId = actor.id;
      } else {
        const own = await this.patients.findByUserId(actor.id);
        if (own === undefined || (patientId !== undefined && patientId.toLowerCase() !== own.id)) {
          throw AppError.forbidden("Patients can only list their own appointments");
        }
        patientId = own.id;
      }
    }
    const { items, totalRecords } = await this.appointments.findPage({ ...query, doctorId, patientId });
    return { items: items.map((item) => this.toResponse(item)), pagination: buildPaginationMeta(totalRecords, query) };
  }

  /** Moves a booked appointment to another free slot of the same doctor. If-Match is REQUIRED. */
  async reschedule(id: string, body: RescheduleDto, actor: AuthenticatedUser, ifMatch: IfMatch | undefined): Promise<VersionedAppointment> {
    if (ifMatch === undefined) {
      throw AppError.preconditionRequired("Send If-Match with the appointment's ETag to reschedule it");
    }
    const current = await this.readable(id, actor);
    // readable() also admits the appointment's DOCTOR; doctors may not reschedule, even with a second role.
    if (!isPrivileged(actor) && !(await this.isOwnPatient(current, actor))) {
      throw AppError.forbidden("Only staff, admins or the patient can reschedule");
    }
    const versions = ifMatch.any ? [current.version] : ifMatch.versions;
    if (!versions.some((version) => version.toUpperCase() === current.version)) throw AppError.preconditionFailed(STALE_MESSAGE);
    this.assertChangeable(current, "rescheduled");
    const slot = await this.requireSlot(current.doctorId, instant(body.startsAt), current.id);

    let moved: AppointmentEntity | undefined;
    try {
      moved = await this.appointments.reschedule(
        current.id,
        { startsAt: toUtcString(slot.startsAt), endsAt: toUtcString(slot.endsAt), updatedAt: this.now().toISOString() },
        versions,
      );
    } catch (error) {
      if (error instanceof VersionMismatchError) throw AppError.preconditionFailed(STALE_MESSAGE);
      if (error instanceof InvalidStateError) throw AppError.conflict(`A ${error.state} appointment can't be rescheduled`);
      if (error instanceof RangeOverlapError || (error instanceof DuplicateKeyError && error.field === "startsAt")) throw slotUnavailable();
      throw error;
    }
    if (moved === undefined) throw AppError.notFound("Appointment not found");
    logger.info("Appointment rescheduled", { appointmentId: moved.id, doctorId: moved.doctorId, actorId: actor.id });
    return this.versioned(moved);
  }

  /** Idempotent: cancelling a cancelled appointment returns it unchanged (200). If-Match optional. */
  async cancel(id: string, actor: AuthenticatedUser, ifMatch?: IfMatch): Promise<VersionedAppointment> {
    const current = await this.readable(id, actor);
    if (current.status === "cancelled") return this.versioned(current);
    this.assertChangeable(current, "cancelled");
    let cancelled: AppointmentEntity | undefined;
    try {
      cancelled = await this.appointments.cancel(current.id, { cancelledAt: this.now().toISOString(), cancelledBy: actor.id }, expectedVersions(ifMatch));
    } catch (error) {
      if (error instanceof VersionMismatchError) throw AppError.preconditionFailed(STALE_MESSAGE);
      throw error;
    }
    if (cancelled === undefined) throw AppError.notFound("Appointment not found");
    logger.info("Appointment cancelled", { appointmentId: cancelled.id, doctorId: cancelled.doctorId, actorId: actor.id });
    return this.versioned(cancelled);
  }

  // -------------------------------------------------------------------------

  /** Free future slots for `days` local dates from `from`. `exceptAppointmentId`'s own slot counts as free. */
  private async availableSlots(
    doctorId: string,
    from: Temporal.PlainDate,
    days: number,
    exceptAppointmentId?: string,
  ): Promise<{ slotMinutes: SlotMinutes; slots: WorkingInterval[] }> {
    const windowStart = toUtcString(from.toZonedDateTime({ timeZone: this.timeZone }).toInstant());
    const windowEnd = toUtcString(from.add({ days }).toZonedDateTime({ timeZone: this.timeZone }).toInstant());
    const [schedule, timeOff, booked] = await Promise.all([
      this.availability.findSchedule(doctorId),
      this.availability.listTimeOff(doctorId, windowStart, windowEnd),
      this.appointments.listBooked(doctorId, windowStart, windowEnd),
    ]);
    const slotMinutes = schedule?.slotMinutes ?? DEFAULT_SLOT_MINUTES;
    const blocked: InstantRange[] = [
      ...timeOff.map((entry) => ({ startsAt: instant(entry.startsAt), endsAt: instant(entry.endsAt) })),
      ...booked.filter((item) => item.id !== exceptAppointmentId).map((item) => ({ startsAt: instant(item.startsAt), endsAt: instant(item.endsAt) })),
    ];
    const now = Temporal.Instant.fromEpochMilliseconds(this.now().getTime());
    const slots = slotsOf(expandWeeklyHours(schedule?.weeklyHours ?? [], this.timeZone, from, days), slotMinutes).filter(
      (slot) => Temporal.Instant.compare(slot.startsAt, now) > 0 && !blocked.some((range) => rangesOverlap(slot, range)),
    );
    return { slotMinutes, slots };
  }

  /**
   * The free slot starting exactly at `startsAt`. Not a future grid slot → 422 (a client error);
   * on the grid but taken or in time-off → 409 SLOT_UNAVAILABLE (someone else got there first).
   */
  private async requireSlot(doctorId: string, startsAt: Temporal.Instant, exceptAppointmentId?: string): Promise<WorkingInterval> {
    const invalid = (message: string) =>
      AppError.validation(message, { issues: [{ location: "body", field: "startsAt", message, code: "custom" }] });
    if (Temporal.Instant.compare(startsAt, Temporal.Instant.fromEpochMilliseconds(this.now().getTime())) <= 0) {
      throw invalid("startsAt must be in the future");
    }
    const date = startsAt.toZonedDateTimeISO(this.timeZone).toPlainDate();
    const schedule = await this.availability.findSchedule(doctorId);
    const grid = slotsOf(expandWeeklyHours(schedule?.weeklyHours ?? [], this.timeZone, date, 1), schedule?.slotMinutes ?? DEFAULT_SLOT_MINUTES);
    if (!grid.some((slot) => slot.startsAt.equals(startsAt))) {
      throw invalid("startsAt is not one of the doctor's slots (see GET /doctors/{id}/slots)");
    }
    const free = (await this.availableSlots(doctorId, date, 1, exceptAppointmentId)).slots.find((slot) => slot.startsAt.equals(startsAt));
    if (free === undefined) throw slotUnavailable();
    return free;
  }

  private assertChangeable(appointment: AppointmentEntity, change: "rescheduled" | "cancelled"): void {
    if (appointment.status !== "booked") throw AppError.conflict(`A ${appointment.status} appointment can't be ${change}`);
    if (Date.parse(appointment.startsAt) <= this.now().getTime()) {
      throw AppError.conflict(`An appointment that has already started can't be ${change}`);
    }
  }

  /** Loads an appointment the actor may see. Patients and doctors get the same 403 for "not yours" and "missing". */
  private async readable(id: string, actor: AuthenticatedUser): Promise<AppointmentEntity> {
    const appointment = await this.appointments.findById(id);
    if (isPrivileged(actor)) {
      if (appointment === undefined) throw AppError.notFound("Appointment not found");
      return appointment;
    }
    if (appointment !== undefined) {
      if (actor.roles.includes("doctor") && appointment.doctorId === actor.id.toLowerCase()) return appointment;
      if (await this.isOwnPatient(appointment, actor)) return appointment;
    }
    throw AppError.forbidden("You can only access your own appointments");
  }

  /** Is the actor the appointment's patient (a patient login linked to that patient record)? */
  private async isOwnPatient(appointment: AppointmentEntity, actor: AuthenticatedUser): Promise<boolean> {
    if (!actor.roles.includes("patient")) return false;
    const own = await this.patients.findByUserId(actor.id);
    return own !== undefined && own.id === appointment.patientId;
  }

  /**
   * A slot conflict can be this request's OWN first attempt (same Idempotency-Key) that committed a
   * moment ago, e.g. a client retry while the original was still running. Answer that like a retry.
   */
  private async replayOrConflict(actorId: string, idempotencyKey: string, requestHash: string): Promise<BookingResult> {
    const winner = await this.appointments.findByIdempotencyKey(actorId, idempotencyKey);
    if (winner !== undefined) return this.replay(winner, requestHash);
    throw slotUnavailable();
  }

  private replay(earlier: AppointmentEntity, requestHash: string): BookingResult {
    if (earlier.requestHash !== requestHash) {
      throw new AppError({
        message: "This Idempotency-Key was already used for a different booking request. Use a new key for a new booking.",
        statusCode: HTTP_STATUS.UNPROCESSABLE_ENTITY,
        code: ERROR_CODES.IDEMPOTENCY_KEY_REUSED,
      });
    }
    return { ...this.versioned(earlier), replayed: true };
  }

  private async findDoctorOrThrow(doctorId: string): Promise<void> {
    if ((await this.doctors.findById(doctorId)) === undefined) throw AppError.notFound("Doctor not found");
  }

  private versioned(appointment: AppointmentEntity): VersionedAppointment {
    return { appointment: this.toResponse(appointment), version: appointment.version };
  }

  private toResponse(item: AppointmentEntity): AppointmentResponseDto {
    return toAppointmentResponse(item, this.timeZone);
  }
}
