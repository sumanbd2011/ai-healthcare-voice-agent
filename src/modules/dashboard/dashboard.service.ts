import type { AuthenticatedUser } from "../../interfaces/auth.interface.js";
import { toAppointmentResponse } from "../appointments/appointment.mapper.js";
import type { AppointmentRepository } from "../appointments/appointment.repository.js";
import type { AvailabilityRepository, DoctorScheduleEntity } from "../availability/availability.repository.js";
import { expandWeeklyHours, subtractRanges, todayIn, toLocalString, toUtcString } from "../availability/clinic-time.js";
import type { DoctorRepository } from "../doctors/doctor.repository.js";
import type { PatientRepository } from "../patients/patient.repository.js";
import { MAX_NEXT_APPOINTMENTS, type DashboardQueryDto, type DashboardSummaryDto, type MeDto } from "./dashboard.schemas.js";

export interface DashboardServiceDeps {
  doctors: DoctorRepository;
  patients: PatientRepository;
  availability: AvailabilityRepository;
  appointments: AppointmentRepository;
  timeZone: string;
  now?: () => Date;
}

type WorkingDoctor = DashboardSummaryDto["doctorsWorkingToday"][number];

/**
 * Read-only views for the dashboard. "Today" is always the CLINIC's date: at 01:00 in Dhaka it is
 * already tomorrow compared to UTC, and a local day can be 23 or 25 hours long.
 *
 * Scope: staff and admins see the whole clinic; a doctor sees only their own day.
 */
export class DashboardService {
  private readonly doctors: DoctorRepository;
  private readonly patients: PatientRepository;
  private readonly availability: AvailabilityRepository;
  private readonly appointments: AppointmentRepository;
  private readonly timeZone: string;
  private readonly now: () => Date;

  constructor(deps: DashboardServiceDeps) {
    this.doctors = deps.doctors;
    this.patients = deps.patients;
    this.availability = deps.availability;
    this.appointments = deps.appointments;
    this.timeZone = deps.timeZone;
    this.now = deps.now ?? (() => new Date());
  }

  /** GET /me: who am I, which records are mine, and which zone to show times in. */
  async me(actor: AuthenticatedUser): Promise<MeDto> {
    const [patient, doctor] = await Promise.all([
      actor.roles.includes("patient") ? this.patients.findByUserId(actor.id) : Promise.resolve(undefined),
      actor.roles.includes("doctor") ? this.doctors.findById(actor.id) : Promise.resolve(undefined),
    ]);
    return {
      id: actor.id,
      roles: [...actor.roles],
      timeZone: this.timeZone,
      patientId: patient?.id ?? null,
      doctorId: doctor?.id ?? null,
    };
  }

  async summary(query: DashboardQueryDto, actor: AuthenticatedUser): Promise<DashboardSummaryDto> {
    const privileged = actor.roles.includes("staff") || actor.roles.includes("admin");
    const doctorId = privileged ? undefined : actor.id.toLowerCase();
    const date = query.date === undefined ? todayIn(this.timeZone, this.now()) : Temporal.PlainDate.from(query.date);
    const startsAt = toUtcString(date.toZonedDateTime({ timeZone: this.timeZone }).toInstant());
    const endsAt = toUtcString(date.add({ days: 1 }).toZonedDateTime({ timeZone: this.timeZone }).toInstant());
    const nowIso = this.now().toISOString();
    const upcomingFrom = nowIso > startsAt ? nowIso : startsAt;

    const count = async (status?: "booked" | "cancelled") =>
      (await this.appointments.findPage({ doctorId, status, from: startsAt, to: endsAt, page: 1, pageSize: 1, sortOrder: "asc" })).totalRecords;
    const [booked, cancelled, next, schedules] = await Promise.all([
      count("booked"),
      count("cancelled"),
      upcomingFrom < endsAt
        ? this.appointments.findPage({ doctorId, status: "booked", from: upcomingFrom, to: endsAt, page: 1, pageSize: MAX_NEXT_APPOINTMENTS, sortOrder: "asc" })
        : Promise.resolve({ items: [], totalRecords: 0 }),
      doctorId === undefined
        ? this.availability.listSchedules()
        : this.availability.findSchedule(doctorId).then((schedule) => (schedule === undefined ? [] : [schedule])),
    ]);

    const working = await Promise.all(schedules.map((schedule) => this.workingDoctor(schedule, date, startsAt, endsAt)));
    return {
      scope: privileged ? "clinic" : "doctor",
      timeZone: this.timeZone,
      date: date.toString(),
      startsAt,
      endsAt,
      appointments: { total: booked + cancelled, booked, cancelled },
      nextAppointments: next.items.map((item) => toAppointmentResponse(item, this.timeZone)),
      doctorsWorkingToday: working
        .filter((doctor): doctor is WorkingDoctor => doctor !== undefined)
        .sort((a, b) => a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName) || a.doctorId.localeCompare(b.doctorId)),
    };
  }

  /** The doctor's hours that date minus time-off, or undefined if they don't work then. */
  private async workingDoctor(
    schedule: DoctorScheduleEntity,
    date: Temporal.PlainDate,
    startsAt: string,
    endsAt: string,
  ): Promise<WorkingDoctor | undefined> {
    const hours = expandWeeklyHours(schedule.weeklyHours, this.timeZone, date, 1);
    if (hours.length === 0) return undefined;
    const [doctor, timeOff, booked] = await Promise.all([
      this.doctors.findById(schedule.doctorId),
      this.availability.listTimeOff(schedule.doctorId, startsAt, endsAt),
      this.appointments.listBooked(schedule.doctorId, startsAt, endsAt),
    ]);
    if (doctor === undefined) return undefined;
    const intervals = subtractRanges(
      hours,
      timeOff.map((entry) => ({ startsAt: Temporal.Instant.from(entry.startsAt), endsAt: Temporal.Instant.from(entry.endsAt) })),
    );
    if (intervals.length === 0) return undefined; // on time-off all day
    return {
      doctorId: doctor.id,
      firstName: doctor.firstName,
      lastName: doctor.lastName,
      specialization: doctor.specialization,
      slotMinutes: schedule.slotMinutes,
      workingIntervals: intervals.map((interval) => ({
        date: interval.date,
        startsAt: toUtcString(interval.startsAt),
        endsAt: toUtcString(interval.endsAt),
        localStartsAt: toLocalString(interval.startsAt, this.timeZone),
        localEndsAt: toLocalString(interval.endsAt, this.timeZone),
      })),
      // listBooked returns overlaps; count only those that START that day, like the totals.
      bookedCount: booked.filter((item) => item.startsAt >= startsAt && item.startsAt < endsAt).length,
    };
  }
}
