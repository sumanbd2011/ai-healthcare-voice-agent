import { randomUUID } from "node:crypto";

import { nextVersion } from "../../repositories/memory-version.js";
import type { DoctorRepository } from "../doctors/doctor.repository.js";
import { RangeOverlapError, VersionMismatchError } from "../../repositories/repository-errors.js";
import { satisfiesPrecondition, type WritePrecondition } from "../../utils/conditional-request.js";
import { dayNumber, type WeeklyHours } from "./clinic-time.js";

/** Slot lengths a doctor can choose (minutes). CK_DoctorSchedules_SlotMinutes mirrors this list. */
export const SLOT_MINUTES = [10, 15, 20, 30, 45, 60] as const;
export type SlotMinutes = (typeof SLOT_MINUTES)[number];
export const DEFAULT_SLOT_MINUTES: SlotMinutes = 15;

/** A doctor's weekly schedule (dbo.DoctorSchedules + dbo.DoctorWeeklyHours). */
export interface DoctorScheduleEntity {
  doctorId: string;
  slotMinutes: SlotMinutes;
  /** Sorted by day (Monday first), then start. Local wall-clock times in the clinic's zone. */
  weeklyHours: WeeklyHours[];
  updatedAt: string;
  /** ROWVERSION token: the ETag of the availability resource. */
  version: string;
}

/** A period the doctor is away (dbo.DoctorTimeOff). Stored and compared in UTC. */
export interface TimeOffEntity {
  id: string;
  doctorId: string;
  /** UTC ISO instants, half-open [startsAt, endsAt). */
  startsAt: string;
  endsAt: string;
  reason: string | null;
  createdBy: string;
  createdAt: string;
}

export type NewSchedule = Pick<DoctorScheduleEntity, "slotMinutes" | "weeklyHours" | "updatedAt">;
export type NewTimeOff = Omit<TimeOffEntity, "id">;

/**
 * Data-access contract (tests/contracts/availability-repository.contract.ts).
 * - saveSchedule replaces the whole schedule atomically. Its `precondition` is checked under the
 *   same lock as the write → VersionMismatchError when it fails: `versions` (If-Match) when the
 *   current version differs or no schedule exists yet; `exists` (If-Match: *) when there is none;
 *   `absent` (If-None-Match: *) when one was already saved (two people creating the first one).
 * - addTimeOff rejects a range that overlaps another of the same doctor (RangeOverlapError);
 *   touching ranges ([9,12) and [12,15)) do not overlap.
 * - `undefined` from saveSchedule / addTimeOff = the doctor does not exist.
 * - Deleting a doctor deletes their availability (ON DELETE CASCADE).
 */
export interface AvailabilityRepository {
  findSchedule(doctorId: string): Promise<DoctorScheduleEntity | undefined>;
  /** Every saved schedule (of existing doctors), by doctor id. For "who works today?". */
  listSchedules(): Promise<DoctorScheduleEntity[]>;
  saveSchedule(doctorId: string, schedule: NewSchedule, precondition?: WritePrecondition): Promise<DoctorScheduleEntity | undefined>;
  /** Time-off overlapping [from, to) (UTC ISO), by start then id. */
  listTimeOff(doctorId: string, from: string, to: string): Promise<TimeOffEntity[]>;
  addTimeOff(input: NewTimeOff): Promise<TimeOffEntity | undefined>;
  deleteTimeOff(doctorId: string, timeOffId: string): Promise<boolean>;
}

export function sortWeeklyHours(hours: readonly WeeklyHours[]): WeeklyHours[] {
  return [...hours].sort((a, b) => dayNumber(a.day) - dayNumber(b.day) || a.start.localeCompare(b.start));
}

const overlaps = (a: { startsAt: string; endsAt: string }, b: { startsAt: string; endsAt: string }) =>
  // UTC ISO strings of one format compare correctly as text.
  a.startsAt < b.endsAt && a.endsAt > b.startsAt;

/**
 * In-memory twin of SqlServerAvailabilityRepository. It asks the doctor repository whether the
 * doctor exists (SQL Server: the locked doctor row + foreign keys); after that, every
 * check-then-write runs without an `await` in between, which on Node's single thread makes it atomic.
 */
export class InMemoryAvailabilityRepository implements AvailabilityRepository {
  private readonly doctors: DoctorRepository;
  private readonly schedules = new Map<string, DoctorScheduleEntity>();
  private readonly timeOff = new Map<string, TimeOffEntity>();

  constructor(doctors: DoctorRepository) {
    this.doctors = doctors;
  }

  private async doctorExists(doctorId: string): Promise<boolean> {
    return (await this.doctors.findById(doctorId)) !== undefined;
  }

  async findSchedule(doctorId: string): Promise<DoctorScheduleEntity | undefined> {
    // A deleted doctor's availability is gone, like ON DELETE CASCADE.
    if (!(await this.doctorExists(doctorId))) return undefined;
    const schedule = this.schedules.get(doctorId.toLowerCase());
    return schedule === undefined ? undefined : structuredClone(schedule);
  }

  async listSchedules(): Promise<DoctorScheduleEntity[]> {
    const schedules: DoctorScheduleEntity[] = [];
    for (const schedule of [...this.schedules.values()].sort((a, b) => a.doctorId.localeCompare(b.doctorId))) {
      if (await this.doctorExists(schedule.doctorId)) schedules.push(structuredClone(schedule));
    }
    return schedules;
  }

  async saveSchedule(doctorId: string, input: NewSchedule, precondition?: WritePrecondition) {
    if (!(await this.doctorExists(doctorId))) return undefined;
    const key = doctorId.toLowerCase();
    const current = this.schedules.get(key);
    if (!satisfiesPrecondition(precondition, current?.version)) throw new VersionMismatchError();
    const saved: DoctorScheduleEntity = {
      doctorId: key,
      slotMinutes: input.slotMinutes,
      weeklyHours: sortWeeklyHours(structuredClone(input.weeklyHours)),
      updatedAt: input.updatedAt,
      version: nextVersion(),
    };
    this.schedules.set(key, saved);
    return structuredClone(saved);
  }

  async listTimeOff(doctorId: string, from: string, to: string): Promise<TimeOffEntity[]> {
    if (!(await this.doctorExists(doctorId))) return [];
    const key = doctorId.toLowerCase();
    return [...this.timeOff.values()]
      .filter((entry) => entry.doctorId === key && overlaps(entry, { startsAt: from, endsAt: to }))
      .sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.id.localeCompare(b.id))
      .map((entry) => structuredClone(entry));
  }

  async addTimeOff(input: NewTimeOff): Promise<TimeOffEntity | undefined> {
    if (!(await this.doctorExists(input.doctorId))) return undefined;
    const doctorId = input.doctorId.toLowerCase();
    for (const existing of this.timeOff.values()) {
      if (existing.doctorId === doctorId && overlaps(existing, input)) throw new RangeOverlapError(existing.id);
    }
    const entry: TimeOffEntity = { ...structuredClone(input), doctorId, id: randomUUID() };
    this.timeOff.set(entry.id, entry);
    return structuredClone(entry);
  }

  async deleteTimeOff(doctorId: string, timeOffId: string): Promise<boolean> {
    if (!(await this.doctorExists(doctorId))) return false;
    const entry = this.timeOff.get(timeOffId.toLowerCase());
    if (entry === undefined || entry.doctorId !== doctorId.toLowerCase()) return false;
    return this.timeOff.delete(entry.id);
  }
}
