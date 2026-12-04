import { sql, type ExpressionBuilder, type Kysely, type Selectable, type Transaction } from "kysely";

import { runQuery } from "../../infrastructure/database/database-errors.js";
import type { AppointmentsTable, Database } from "../../infrastructure/database/database.types.js";
import { fromRowVersion, isGuid, toRowVersions } from "../../infrastructure/database/query-helpers.js";
import { DuplicateKeyError, InvalidStateError, RangeOverlapError, VersionMismatchError } from "../../repositories/repository-errors.js";
import { pageOffset, type PageResult } from "../../utils/pagination.js";
import {
  APPOINTMENT_STATUSES,
  type AppointmentEntity,
  type AppointmentListQuery,
  type AppointmentRepository,
  type AppointmentStatus,
  type CancelChanges,
  type NewAppointment,
  type RescheduleChanges,
} from "./appointment.repository.js";

/** Unique constraint / index name → entity field (for DuplicateKeyError). */
const UNIQUE_FIELDS = {
  UQ_Appointments_CreatedBy_IdempotencyKey: "idempotencyKey",
  UX_Appointments_DoctorId_StartsAt_Booked: "startsAt",
} as const;

function toStatus(value: string): AppointmentStatus {
  const status = APPOINTMENT_STATUSES.find((allowed) => allowed === value);
  if (status === undefined) throw new Error(`Unexpected appointment Status in database: ${value}`);
  return status;
}

function toAppointment(row: Selectable<AppointmentsTable>): AppointmentEntity {
  return {
    id: row.Id.toLowerCase(),
    doctorId: row.DoctorId.toLowerCase(),
    patientId: row.PatientId.toLowerCase(),
    startsAt: row.StartsAt.toISOString(),
    endsAt: row.EndsAt.toISOString(),
    status: toStatus(row.Status),
    reason: row.Reason,
    createdBy: row.CreatedBy,
    idempotencyKey: row.IdempotencyKey,
    requestHash: row.RequestHash,
    createdAt: row.CreatedAt.toISOString(),
    updatedAt: row.UpdatedAt.toISOString(),
    cancelledAt: row.CancelledAt?.toISOString() ?? null,
    cancelledBy: row.CancelledBy,
    version: fromRowVersion(row.RowVersion),
  };
}

/** Per-doctor mutex: locks the doctor row until COMMIT (see the availability repository). */
async function lockDoctor(trx: Transaction<Database>, doctorId: string): Promise<boolean> {
  const locked = await sql<{ Id: string }>`SELECT Id FROM dbo.Doctors WITH (UPDLOCK, HOLDLOCK) WHERE Id = ${doctorId}`.execute(trx);
  return locked.rows.length > 0;
}

/** First BOOKED appointment of the doctor overlapping [startsAt, endsAt), optionally ignoring one. */
async function findOverlap(
  trx: Transaction<Database>,
  doctorId: string,
  startsAt: Date,
  endsAt: Date,
  exceptId?: string,
): Promise<string | undefined> {
  let query = trx
    .selectFrom("Appointments")
    .select("Id")
    .where("DoctorId", "=", doctorId)
    .where("Status", "=", "booked")
    .where("StartsAt", "<", endsAt)
    .where("EndsAt", ">", startsAt);
  if (exceptId !== undefined) query = query.where("Id", "<>", exceptId);
  const row = await query.orderBy("StartsAt").executeTakeFirst();
  return row?.Id.toLowerCase();
}

/**
 * Appointments on SQL Server. Booking = ONE transaction: lock the doctor row, check for an
 * overlapping booked appointment, INSERT. Even if that logic were bypassed, the filtered unique
 * index UX_Appointments_DoctorId_StartsAt_Booked rejects a second booking of the same slot.
 */
export class SqlServerAppointmentRepository implements AppointmentRepository {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  async findById(id: string): Promise<AppointmentEntity | undefined> {
    if (!isGuid(id)) return undefined;
    const row = await runQuery(() => this.db.selectFrom("Appointments").selectAll().where("Id", "=", id).executeTakeFirst());
    return row === undefined ? undefined : toAppointment(row);
  }

  async findByIdempotencyKey(createdBy: string, idempotencyKey: string): Promise<AppointmentEntity | undefined> {
    const row = await runQuery(() =>
      this.db
        .selectFrom("Appointments")
        .selectAll()
        .where("CreatedBy", "=", createdBy)
        .where("IdempotencyKey", "=", idempotencyKey)
        .executeTakeFirst(),
    );
    return row === undefined ? undefined : toAppointment(row);
  }

  async findPage(query: AppointmentListQuery): Promise<PageResult<AppointmentEntity>> {
    if ((query.doctorId !== undefined && !isGuid(query.doctorId)) || (query.patientId !== undefined && !isGuid(query.patientId))) {
      return { items: [], totalRecords: 0 };
    }
    const filter = (eb: ExpressionBuilder<Database, "Appointments">) => {
      const conditions = [];
      if (query.doctorId !== undefined) conditions.push(eb("DoctorId", "=", query.doctorId));
      if (query.patientId !== undefined) conditions.push(eb("PatientId", "=", query.patientId));
      if (query.status !== undefined) conditions.push(eb("Status", "=", query.status));
      if (query.from !== undefined) conditions.push(eb("StartsAt", ">=", new Date(query.from)));
      if (query.to !== undefined) conditions.push(eb("StartsAt", "<", new Date(query.to)));
      return eb.and(conditions);
    };
    const [rows, count] = await runQuery(() =>
      Promise.all([
        this.db
          .selectFrom("Appointments")
          .selectAll()
          .where(filter)
          .orderBy("StartsAt", query.sortOrder)
          .orderBy("Id", query.sortOrder)
          .offset(pageOffset(query))
          .fetch(query.pageSize)
          .execute(),
        this.db
          .selectFrom("Appointments")
          .select((eb) => eb.fn.countAll<number>().as("total"))
          .where(filter)
          .executeTakeFirstOrThrow(),
      ]),
    );
    return { items: rows.map(toAppointment), totalRecords: Number(count.total) };
  }

  async listBooked(doctorId: string, from: string, to: string): Promise<AppointmentEntity[]> {
    if (!isGuid(doctorId)) return [];
    const rows = await runQuery(() =>
      this.db
        .selectFrom("Appointments")
        .selectAll()
        .where("DoctorId", "=", doctorId)
        .where("Status", "=", "booked")
        .where("StartsAt", "<", new Date(to))
        .where("EndsAt", ">", new Date(from))
        .orderBy("StartsAt")
        .execute(),
    );
    return rows.map(toAppointment);
  }

  async hasBooked(doctorId: string, patientId: string): Promise<boolean> {
    if (!isGuid(doctorId) || !isGuid(patientId)) return false;
    const row = await runQuery(() =>
      this.db
        .selectFrom("Appointments")
        .select("Id")
        .where("DoctorId", "=", doctorId)
        .where("PatientId", "=", patientId)
        .where("Status", "=", "booked")
        .executeTakeFirst(),
    );
    return row !== undefined;
  }

  async book(input: NewAppointment): Promise<AppointmentEntity | undefined> {
    if (!isGuid(input.doctorId) || !isGuid(input.patientId)) return undefined;
    const startsAt = new Date(input.startsAt);
    const endsAt = new Date(input.endsAt);
    return runQuery(
      () =>
        this.db.transaction().execute(async (trx) => {
          if (!(await lockDoctor(trx, input.doctorId))) return undefined;
          // The key BEFORE the overlap: a retry racing its own first attempt must be recognized as a
          // retry (→ replay), not as someone else taking the slot. (Same order as in memory; a key
          // reused for another doctor still ends at UQ_Appointments_CreatedBy_IdempotencyKey.)
          const sameKey = await trx
            .selectFrom("Appointments")
            .select("Id")
            .where("CreatedBy", "=", input.createdBy)
            .where("IdempotencyKey", "=", input.idempotencyKey)
            .executeTakeFirst();
          if (sameKey !== undefined) throw new DuplicateKeyError("idempotencyKey");
          const conflict = await findOverlap(trx, input.doctorId, startsAt, endsAt);
          if (conflict !== undefined) throw new RangeOverlapError(conflict);
          const row = await trx
            .insertInto("Appointments")
            .values({
              DoctorId: input.doctorId,
              PatientId: input.patientId,
              StartsAt: startsAt,
              EndsAt: endsAt,
              Reason: input.reason,
              CreatedBy: input.createdBy,
              IdempotencyKey: input.idempotencyKey,
              RequestHash: input.requestHash,
              CreatedAt: new Date(input.createdAt),
              UpdatedAt: new Date(input.updatedAt),
            })
            .outputAll("inserted")
            .executeTakeFirstOrThrow();
          return toAppointment(row);
        }),
      UNIQUE_FIELDS,
    );
  }

  async reschedule(id: string, changes: RescheduleChanges, expectedVersions: readonly string[]): Promise<AppointmentEntity | undefined> {
    if (!isGuid(id)) return undefined;
    const doctor = await runQuery(() => this.db.selectFrom("Appointments").select("DoctorId").where("Id", "=", id).executeTakeFirst());
    if (doctor === undefined) return undefined;
    const startsAt = new Date(changes.startsAt);
    const endsAt = new Date(changes.endsAt);
    return runQuery(
      () =>
        this.db.transaction().execute(async (trx) => {
          await lockDoctor(trx, doctor.DoctorId);
          const current = await trx.selectFrom("Appointments").selectAll().where("Id", "=", id).executeTakeFirst();
          if (current === undefined) return undefined;
          const currentVersion = fromRowVersion(current.RowVersion);
          if (!expectedVersions.some((version) => version.toUpperCase() === currentVersion)) throw new VersionMismatchError();
          if (current.Status !== "booked") throw new InvalidStateError(current.Status);
          const conflict = await findOverlap(trx, current.DoctorId, startsAt, endsAt, current.Id);
          if (conflict !== undefined) throw new RangeOverlapError(conflict);
          // Cancel does not take the doctor lock, so it can commit between the read above and this
          // write. The version and status are therefore checked again IN the UPDATE (atomic).
          const row = await trx
            .updateTable("Appointments")
            .set({ StartsAt: startsAt, EndsAt: endsAt, UpdatedAt: new Date(changes.updatedAt) })
            .outputAll("inserted")
            .where("Id", "=", id)
            .where("Status", "=", "booked")
            .where("RowVersion", "in", toRowVersions([currentVersion]))
            .executeTakeFirst();
          if (row !== undefined) return toAppointment(row);
          const latest = await trx.selectFrom("Appointments").select(["Status", "RowVersion"]).where("Id", "=", id).executeTakeFirst();
          if (latest === undefined) return undefined;
          if (!expectedVersions.some((version) => version.toUpperCase() === fromRowVersion(latest.RowVersion))) throw new VersionMismatchError();
          throw new InvalidStateError(latest.Status);
        }),
      UNIQUE_FIELDS,
    );
  }

  async cancel(id: string, changes: CancelChanges, expectedVersions?: readonly string[]): Promise<AppointmentEntity | undefined> {
    if (!isGuid(id)) return undefined;
    const cancelledAt = new Date(changes.cancelledAt);
    // One statement: only a BOOKED row (with the expected version, if any) is changed.
    const updated = await runQuery(() => {
      let query = this.db
        .updateTable("Appointments")
        .set({ Status: "cancelled", CancelledAt: cancelledAt, CancelledBy: changes.cancelledBy, UpdatedAt: cancelledAt })
        .outputAll("inserted")
        .where("Id", "=", id)
        .where("Status", "=", "booked");
      if (expectedVersions !== undefined) {
        const versions = toRowVersions(expectedVersions);
        if (versions.length === 0) return Promise.resolve(undefined);
        query = query.where("RowVersion", "in", versions);
      }
      return query.executeTakeFirst();
    });
    if (updated !== undefined) return toAppointment(updated);

    // Nothing changed: missing, already cancelled (idempotent → return it), or a stale version.
    const current = await this.findById(id);
    if (current === undefined || current.status === "cancelled") return current;
    throw new VersionMismatchError();
  }
}
