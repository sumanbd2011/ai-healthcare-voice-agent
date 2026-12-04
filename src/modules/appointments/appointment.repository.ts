import { randomUUID } from "node:crypto";

import { nextVersion } from "../../repositories/memory-version.js";
import {
  DuplicateKeyError,
  InvalidStateError,
  RangeOverlapError,
  VersionMismatchError,
} from "../../repositories/repository-errors.js";
import type { SortOrder } from "../../utils/common-schemas.js";
import { KeyedMutex } from "../../utils/keyed-mutex.js";
import { paginateArray, type PageRequest, type PageResult } from "../../utils/pagination.js";
import type { DoctorRepository } from "../doctors/doctor.repository.js";
import type { PatientRepository } from "../patients/patient.repository.js";

export const APPOINTMENT_STATUSES = ["booked", "cancelled"] as const;
export type AppointmentStatus = (typeof APPOINTMENT_STATUSES)[number];

/** One appointment (dbo.Appointments). Times are UTC ISO strings, half-open [startsAt, endsAt). */
export interface AppointmentEntity {
  id: string;
  doctorId: string;
  patientId: string;
  startsAt: string;
  endsAt: string;
  status: AppointmentStatus;
  /** Reason for the visit. May contain PHI: never log it. */
  reason: string | null;
  createdBy: string;
  /** The client's Idempotency-Key; unique per createdBy. */
  idempotencyKey: string;
  /** SHA-256 (hex) of the normalized booking request: tells a retry from a reused key. */
  requestHash: string;
  createdAt: string;
  updatedAt: string;
  cancelledAt: string | null;
  cancelledBy: string | null;
  version: string;
}

export type NewAppointment = Omit<AppointmentEntity, "id" | "status" | "cancelledAt" | "cancelledBy" | "version">;

export interface RescheduleChanges {
  startsAt: string;
  endsAt: string;
  updatedAt: string;
}

export interface CancelChanges {
  cancelledAt: string;
  cancelledBy: string;
}

export interface AppointmentListQuery extends PageRequest {
  doctorId?: string | undefined;
  patientId?: string | undefined;
  status?: AppointmentStatus | undefined;
  /** UTC ISO; appointments that START in [from, to). */
  from?: string | undefined;
  to?: string | undefined;
  sortOrder: SortOrder;
}

/**
 * Data-access contract (tests/contracts/appointment-repository.contract.ts). Per doctor, booked
 * appointments never overlap: every write that can create an overlap runs under a per-doctor lock.
 * - book: RangeOverlapError(conflictingId) when it overlaps a booked appointment of the doctor;
 *   DuplicateKeyError("idempotencyKey") when (createdBy, idempotencyKey) exists;
 *   DuplicateKeyError("startsAt") when the database's unique slot index fires (the last line of defense);
 *   `undefined` when the doctor does not exist.
 * - reschedule: needs the current version (VersionMismatchError otherwise); InvalidStateError if
 *   not booked; RangeOverlapError against OTHER booked appointments; `undefined` if missing.
 * - cancel: idempotent (an already-cancelled appointment is returned unchanged, without a version
 *   check); `undefined` if missing. A cancelled slot can be booked again.
 */
export interface AppointmentRepository {
  findById(id: string): Promise<AppointmentEntity | undefined>;
  findByIdempotencyKey(createdBy: string, idempotencyKey: string): Promise<AppointmentEntity | undefined>;
  /** Sorted by startsAt (sortOrder), then id. */
  findPage(query: AppointmentListQuery): Promise<PageResult<AppointmentEntity>>;
  /** Booked appointments of the doctor overlapping [from, to), by start. */
  listBooked(doctorId: string, from: string, to: string): Promise<AppointmentEntity[]>;
  /** Does the doctor have any booked appointment with the patient? ("their own patients") */
  hasBooked(doctorId: string, patientId: string): Promise<boolean>;
  book(input: NewAppointment): Promise<AppointmentEntity | undefined>;
  reschedule(id: string, changes: RescheduleChanges, expectedVersions: readonly string[]): Promise<AppointmentEntity | undefined>;
  cancel(id: string, changes: CancelChanges, expectedVersions?: readonly string[]): Promise<AppointmentEntity | undefined>;
}

const overlaps = (a: { startsAt: string; endsAt: string }, b: { startsAt: string; endsAt: string }) =>
  // UTC ISO strings of one format compare correctly as text.
  a.startsAt < b.endsAt && a.endsAt > b.startsAt;

const versionMatches = (expected: readonly string[], current: string) => expected.some((version) => version.toUpperCase() === current);

/**
 * In-memory twin of SqlServerAppointmentRepository. A per-doctor KeyedMutex plays the role of
 * SQL Server's locked doctor row: book and reschedule of one doctor run one at a time.
 * Inside the lock, the checks and the write have no `await` between them.
 * Like ON DELETE CASCADE, appointments of a deleted doctor or patient disappear.
 */
export class InMemoryAppointmentRepository implements AppointmentRepository {
  private readonly doctors: DoctorRepository;
  private readonly patients: PatientRepository;
  private readonly appointments = new Map<string, AppointmentEntity>();
  private readonly doctorLocks = new KeyedMutex();

  constructor(doctors: DoctorRepository, patients: PatientRepository) {
    this.doctors = doctors;
    this.patients = patients;
  }

  async findById(id: string): Promise<AppointmentEntity | undefined> {
    await this.dropOrphans();
    const found = this.appointments.get(id.toLowerCase());
    return found === undefined ? undefined : structuredClone(found);
  }

  async findByIdempotencyKey(createdBy: string, idempotencyKey: string): Promise<AppointmentEntity | undefined> {
    await this.dropOrphans();
    const found = this.findByKeySync(createdBy, idempotencyKey);
    return found === undefined ? undefined : structuredClone(found);
  }

  async findPage(query: AppointmentListQuery): Promise<PageResult<AppointmentEntity>> {
    await this.dropOrphans();
    const doctorId = query.doctorId?.toLowerCase();
    const patientId = query.patientId?.toLowerCase();
    const direction = query.sortOrder === "asc" ? 1 : -1;
    const matching = [...this.appointments.values()]
      .filter(
        (item) =>
          (doctorId === undefined || item.doctorId === doctorId) &&
          (patientId === undefined || item.patientId === patientId) &&
          (query.status === undefined || item.status === query.status) &&
          (query.from === undefined || item.startsAt >= query.from) &&
          (query.to === undefined || item.startsAt < query.to),
      )
      .sort((a, b) => direction * (a.startsAt.localeCompare(b.startsAt) || a.id.localeCompare(b.id)));
    const page = paginateArray(matching, query);
    return { items: page.items.map((item) => structuredClone(item)), totalRecords: page.totalRecords };
  }

  async listBooked(doctorId: string, from: string, to: string): Promise<AppointmentEntity[]> {
    await this.dropOrphans();
    return this.bookedOf(doctorId.toLowerCase())
      .filter((item) => overlaps(item, { startsAt: from, endsAt: to }))
      .map((item) => structuredClone(item));
  }

  async hasBooked(doctorId: string, patientId: string): Promise<boolean> {
    await this.dropOrphans();
    const patient = patientId.toLowerCase();
    return this.bookedOf(doctorId.toLowerCase()).some((item) => item.patientId === patient);
  }

  async book(input: NewAppointment): Promise<AppointmentEntity | undefined> {
    await this.dropOrphans();
    const doctorId = input.doctorId.toLowerCase();
    return this.doctorLocks.run(doctorId, async () => {
      if ((await this.doctors.findById(doctorId)) === undefined) return undefined;
      // From here on: no await until the write.
      if (this.findByKeySync(input.createdBy, input.idempotencyKey) !== undefined) throw new DuplicateKeyError("idempotencyKey");
      const conflict = this.bookedOf(doctorId).find((item) => overlaps(item, input));
      if (conflict !== undefined) throw new RangeOverlapError(conflict.id);
      const created: AppointmentEntity = {
        ...structuredClone(input),
        id: randomUUID(),
        doctorId,
        patientId: input.patientId.toLowerCase(),
        status: "booked",
        cancelledAt: null,
        cancelledBy: null,
        version: nextVersion(),
      };
      this.appointments.set(created.id, created);
      return structuredClone(created);
    });
  }

  async reschedule(id: string, changes: RescheduleChanges, expectedVersions: readonly string[]): Promise<AppointmentEntity | undefined> {
    await this.dropOrphans();
    const current = this.appointments.get(id.toLowerCase());
    if (current === undefined) return undefined;
    return this.doctorLocks.run(current.doctorId, async () => {
      const latest = this.appointments.get(current.id);
      if (latest === undefined) return undefined;
      if (!versionMatches(expectedVersions, latest.version)) throw new VersionMismatchError();
      if (latest.status !== "booked") throw new InvalidStateError(latest.status);
      const conflict = this.bookedOf(latest.doctorId).find((item) => item.id !== latest.id && overlaps(item, changes));
      if (conflict !== undefined) throw new RangeOverlapError(conflict.id);
      const updated: AppointmentEntity = { ...latest, ...changes, version: nextVersion() };
      this.appointments.set(updated.id, updated);
      return structuredClone(updated);
    });
  }

  async cancel(id: string, changes: CancelChanges, expectedVersions?: readonly string[]): Promise<AppointmentEntity | undefined> {
    await this.dropOrphans();
    const current = this.appointments.get(id.toLowerCase());
    if (current === undefined) return undefined;
    if (current.status === "cancelled") return structuredClone(current);
    if (expectedVersions !== undefined && !versionMatches(expectedVersions, current.version)) throw new VersionMismatchError();
    const cancelled: AppointmentEntity = {
      ...current,
      status: "cancelled",
      cancelledAt: changes.cancelledAt,
      cancelledBy: changes.cancelledBy,
      updatedAt: changes.cancelledAt,
      version: nextVersion(),
    };
    this.appointments.set(cancelled.id, cancelled);
    return structuredClone(cancelled);
  }

  /** The cascade: forget appointments whose doctor or patient no longer exists. Runs before every operation. */
  private async dropOrphans(): Promise<void> {
    const items = [...this.appointments.values()];
    const missing = async (ids: Set<string>, exists: (id: string) => Promise<unknown>) => {
      const results = await Promise.all([...ids].map(async (id) => ((await exists(id)) === undefined ? id : undefined)));
      return new Set(results.filter((id) => id !== undefined));
    };
    const [goneDoctors, gonePatients] = await Promise.all([
      missing(new Set(items.map((item) => item.doctorId)), (id) => this.doctors.findById(id)),
      missing(new Set(items.map((item) => item.patientId)), (id) => this.patients.findById(id)),
    ]);
    for (const item of items) {
      if (goneDoctors.has(item.doctorId) || gonePatients.has(item.patientId)) this.appointments.delete(item.id);
    }
  }

  private bookedOf(doctorId: string): AppointmentEntity[] {
    return [...this.appointments.values()]
      .filter((item) => item.doctorId === doctorId && item.status === "booked")
      .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  }

  private findByKeySync(createdBy: string, idempotencyKey: string): AppointmentEntity | undefined {
    // Binary comparison, like the BIN2 collation of both columns.
    return [...this.appointments.values()].find((item) => item.createdBy === createdBy && item.idempotencyKey === idempotencyKey);
  }
}
