import { sql, type Kysely, type Selectable, type Transaction } from "kysely";

import { runQuery } from "../../infrastructure/database/database-errors.js";
import type {
  Database,
  DoctorSchedulesTable,
  DoctorTimeOffTable,
  DoctorWeeklyHoursTable,
} from "../../infrastructure/database/database.types.js";
import { fromRowVersion, isGuid } from "../../infrastructure/database/query-helpers.js";
import { RangeOverlapError, VersionMismatchError } from "../../repositories/repository-errors.js";
import { satisfiesPrecondition, type WritePrecondition } from "../../utils/conditional-request.js";
import {
  SLOT_MINUTES,
  sortWeeklyHours,
  type AvailabilityRepository,
  type DoctorScheduleEntity,
  type NewSchedule,
  type NewTimeOff,
  type SlotMinutes,
  type TimeOffEntity,
} from "./availability.repository.js";
import { dayName, dayNumber, type WeeklyHours } from "./clinic-time.js";

/** TIME(0) comes back as a Date on 1970-01-01 UTC: keep "HH:MM". */
function toHhMm(value: Date): string {
  return value.toISOString().slice(11, 16);
}

function toSlotMinutes(value: number): SlotMinutes {
  const slot = SLOT_MINUTES.find((allowed) => allowed === value);
  if (slot === undefined) throw new Error(`Unexpected SlotMinutes in database: ${value}`);
  return slot;
}

function toSchedule(row: Selectable<DoctorSchedulesTable>, hours: readonly Selectable<DoctorWeeklyHoursTable>[]): DoctorScheduleEntity {
  return {
    doctorId: row.DoctorId.toLowerCase(),
    slotMinutes: toSlotMinutes(row.SlotMinutes),
    weeklyHours: sortWeeklyHours(
      hours.map((hour): WeeklyHours => ({ day: dayName(hour.DayOfWeek), start: toHhMm(hour.StartTime), end: toHhMm(hour.EndTime) })),
    ),
    updatedAt: row.UpdatedAt.toISOString(),
    version: fromRowVersion(row.RowVersion),
  };
}

function toTimeOff(row: Selectable<DoctorTimeOffTable>): TimeOffEntity {
  return {
    id: row.Id.toLowerCase(),
    doctorId: row.DoctorId.toLowerCase(),
    startsAt: row.StartsAt.toISOString(),
    endsAt: row.EndsAt.toISOString(),
    reason: row.Reason,
    createdBy: row.CreatedBy,
    createdAt: row.CreatedAt.toISOString(),
  };
}

/**
 * Locks the doctor's row until COMMIT: a per-doctor mutex for every availability write, so two
 * requests can't both pass the overlap or version check and then both write. Returns false if
 * the doctor does not exist. (Table hints have no Kysely builder; the value is still a parameter.)
 */
async function lockDoctor(trx: Transaction<Database>, doctorId: string): Promise<boolean> {
  const locked = await sql<{ Id: string }>`SELECT Id FROM dbo.Doctors WITH (UPDLOCK, HOLDLOCK) WHERE Id = ${doctorId}`.execute(trx);
  return locked.rows.length > 0;
}

/**
 * Availability on SQL Server (dbo.DoctorSchedules, dbo.DoctorWeeklyHours, dbo.DoctorTimeOff).
 * A schedule save replaces the weekly hours inside one transaction, so readers never see half of it.
 */
export class SqlServerAvailabilityRepository implements AvailabilityRepository {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  async findSchedule(doctorId: string): Promise<DoctorScheduleEntity | undefined> {
    if (!isGuid(doctorId)) return undefined;
    return runQuery(async () => {
      const [row, hours] = await Promise.all([
        this.db.selectFrom("DoctorSchedules").selectAll().where("DoctorId", "=", doctorId).executeTakeFirst(),
        this.db.selectFrom("DoctorWeeklyHours").selectAll().where("DoctorId", "=", doctorId).execute(),
      ]);
      return row === undefined ? undefined : toSchedule(row, hours);
    });
  }

  async listSchedules(): Promise<DoctorScheduleEntity[]> {
    // Two queries for all doctors (not one per doctor); grouped in memory.
    const [rows, hours] = await runQuery(() =>
      Promise.all([
        this.db.selectFrom("DoctorSchedules").selectAll().execute(),
        this.db.selectFrom("DoctorWeeklyHours").selectAll().execute(),
      ]),
    );
    const hoursByDoctor = new Map<string, Selectable<DoctorWeeklyHoursTable>[]>();
    for (const hour of hours) {
      const key = hour.DoctorId.toLowerCase();
      hoursByDoctor.set(key, [...(hoursByDoctor.get(key) ?? []), hour]);
    }
    return rows
      .map((row) => toSchedule(row, hoursByDoctor.get(row.DoctorId.toLowerCase()) ?? []))
      .sort((a, b) => a.doctorId.localeCompare(b.doctorId));
  }

  async saveSchedule(doctorId: string, input: NewSchedule, precondition?: WritePrecondition): Promise<DoctorScheduleEntity | undefined> {
    if (!isGuid(doctorId)) return undefined;
    return runQuery(() =>
      this.db.transaction().execute(async (trx) => {
        if (!(await lockDoctor(trx, doctorId))) return undefined;

        // The doctor row lock serializes writers, so two "first" saves can't both see "no schedule yet".
        const current = await trx.selectFrom("DoctorSchedules").selectAll().where("DoctorId", "=", doctorId).executeTakeFirst();
        if (!satisfiesPrecondition(precondition, current === undefined ? undefined : fromRowVersion(current.RowVersion))) {
          throw new VersionMismatchError();
        }

        const updatedAt = new Date(input.updatedAt);
        // Always write the schedule row, even if only the hours change: that bumps RowVersion.
        const row =
          current === undefined
            ? await trx
                .insertInto("DoctorSchedules")
                .values({ DoctorId: doctorId, SlotMinutes: input.slotMinutes, UpdatedAt: updatedAt })
                .outputAll("inserted")
                .executeTakeFirstOrThrow()
            : await trx
                .updateTable("DoctorSchedules")
                .set({ SlotMinutes: input.slotMinutes, UpdatedAt: updatedAt })
                .outputAll("inserted")
                .where("DoctorId", "=", doctorId)
                .executeTakeFirstOrThrow();

        await trx.deleteFrom("DoctorWeeklyHours").where("DoctorId", "=", doctorId).execute();
        if (input.weeklyHours.length > 0) {
          await trx
            .insertInto("DoctorWeeklyHours")
            .values(
              input.weeklyHours.map((hour) => ({
                DoctorId: doctorId,
                DayOfWeek: dayNumber(hour.day),
                StartTime: hour.start,
                EndTime: hour.end,
              })),
            )
            .execute();
        }
        const hours = await trx.selectFrom("DoctorWeeklyHours").selectAll().where("DoctorId", "=", doctorId).execute();
        return toSchedule(row, hours);
      }),
    );
  }

  async listTimeOff(doctorId: string, from: string, to: string): Promise<TimeOffEntity[]> {
    if (!isGuid(doctorId)) return [];
    const rows = await runQuery(() =>
      this.db
        .selectFrom("DoctorTimeOff")
        .selectAll()
        .where("DoctorId", "=", doctorId)
        .where("StartsAt", "<", new Date(to))
        .where("EndsAt", ">", new Date(from))
        // Ranges of one doctor never overlap, so StartsAt alone is already a total order.
        .orderBy("StartsAt")
        .execute(),
    );
    return rows.map(toTimeOff);
  }

  async addTimeOff(input: NewTimeOff): Promise<TimeOffEntity | undefined> {
    if (!isGuid(input.doctorId)) return undefined;
    const startsAt = new Date(input.startsAt);
    const endsAt = new Date(input.endsAt);
    return runQuery(() =>
      this.db.transaction().execute(async (trx) => {
        if (!(await lockDoctor(trx, input.doctorId))) return undefined;

        // Half-open overlap: an existing [s, e) overlaps the new [S, E) when s < E and e > S.
        const overlapping = await trx
          .selectFrom("DoctorTimeOff")
          .select("Id")
          .where("DoctorId", "=", input.doctorId)
          .where("StartsAt", "<", endsAt)
          .where("EndsAt", ">", startsAt)
          .orderBy("StartsAt")
          .executeTakeFirst();
        if (overlapping !== undefined) throw new RangeOverlapError(overlapping.Id.toLowerCase());

        const row = await trx
          .insertInto("DoctorTimeOff")
          .values({
            DoctorId: input.doctorId,
            StartsAt: startsAt,
            EndsAt: endsAt,
            Reason: input.reason,
            CreatedBy: input.createdBy,
            CreatedAt: new Date(input.createdAt),
          })
          .outputAll("inserted")
          .executeTakeFirstOrThrow();
        return toTimeOff(row);
      }),
    );
  }

  async deleteTimeOff(doctorId: string, timeOffId: string): Promise<boolean> {
    if (!isGuid(doctorId) || !isGuid(timeOffId)) return false;
    const result = await runQuery(() =>
      this.db.deleteFrom("DoctorTimeOff").where("Id", "=", timeOffId).where("DoctorId", "=", doctorId).executeTakeFirst(),
    );
    return result.numDeletedRows > 0n;
  }
}
