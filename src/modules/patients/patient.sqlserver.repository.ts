import type { Insertable, Kysely, Selectable, Updateable } from "kysely";

import { runQuery } from "../../infrastructure/database/database-errors.js";
import type { Database, PatientsTable, PhiAccessLogTable } from "../../infrastructure/database/database.types.js";
import { escapeLikePattern, fromRowVersion, isGuid, toRowVersions, topLimit } from "../../infrastructure/database/query-helpers.js";
import { ROLES, type Role } from "../../interfaces/auth.interface.js";
import { VersionMismatchError } from "../../repositories/repository-errors.js";
import { pageOffset, type PageRequest, type PageResult } from "../../utils/pagination.js";
import {
  MASKED_FIELDS,
  PHI_ACCESS_ACTIONS,
  PREFERRED_LANGUAGES,
  type MaskedField,
  type PatientSortField,
  type PhiAccessAction,
  type PreferredLanguage,
} from "./patient.constants.js";
import type { PatientEntity, PhiAccessEntry } from "./patient.entity.js";
import {
  classifyPatientSearch,
  type NewPatient,
  type PatientChanges,
  type PatientListQuery,
  type PatientRepository,
  type PhiAccessLogRepository,
} from "./patient.repository.js";

/** Allow-list: the only columns a client's `sortBy` can become. */
const SORT_COLUMNS = {
  lastName: "LastName",
  firstName: "FirstName",
  mrn: "Mrn",
  createdAt: "CreatedAt",
} as const satisfies Record<PatientSortField, keyof PatientsTable>;

const UNIQUE_CONSTRAINT_FIELDS: Readonly<Record<string, string>> = { UX_Patients_UserId: "userId" };

const isOneOf =
  <T extends string>(values: readonly T[]) =>
  (value: string): value is T =>
    (values as readonly string[]).includes(value);
const isLanguage = isOneOf<PreferredLanguage>(PREFERRED_LANGUAGES);
const isMaskedField = isOneOf<MaskedField>(MASKED_FIELDS);
const isAction = isOneOf<PhiAccessAction>(PHI_ACCESS_ACTIONS);
const isRole = isOneOf<Role>(ROLES);

function toEntity(row: Selectable<PatientsTable>): PatientEntity {
  if (!isLanguage(row.PreferredLanguage)) throw new Error("dbo.Patients contains an unknown language");
  return {
    id: row.Id.toLowerCase(),
    mrn: row.Mrn,
    firstName: row.FirstName,
    lastName: row.LastName,
    // DATE arrives as UTC midnight (tedious useUTC): the first 10 characters are the calendar date.
    dateOfBirth: row.DateOfBirth.toISOString().slice(0, 10),
    phone: row.Phone,
    email: row.Email,
    preferredLanguage: row.PreferredLanguage,
    userId: row.UserId,
    createdAt: row.CreatedAt.toISOString(),
    updatedAt: row.UpdatedAt.toISOString(),
    version: fromRowVersion(row.RowVersion),
  };
}

function toInsertRow(input: NewPatient): Insertable<PatientsTable> {
  return {
    FirstName: input.firstName,
    LastName: input.lastName,
    DateOfBirth: input.dateOfBirth,
    Phone: input.phone,
    Email: input.email,
    PreferredLanguage: input.preferredLanguage,
    UserId: input.userId,
    CreatedAt: new Date(input.createdAt),
    UpdatedAt: new Date(input.updatedAt),
  };
}

function toUpdateRow(changes: PatientChanges): Updateable<PatientsTable> {
  const row: Updateable<PatientsTable> = {};
  if (changes.firstName !== undefined) row.FirstName = changes.firstName;
  if (changes.lastName !== undefined) row.LastName = changes.lastName;
  if (changes.dateOfBirth !== undefined) row.DateOfBirth = changes.dateOfBirth;
  if (changes.phone !== undefined) row.Phone = changes.phone;
  if (changes.email !== undefined) row.Email = changes.email;
  if (changes.preferredLanguage !== undefined) row.PreferredLanguage = changes.preferredLanguage;
  if (changes.userId !== undefined) row.UserId = changes.userId;
  if (changes.createdAt !== undefined) row.CreatedAt = new Date(changes.createdAt);
  if (changes.updatedAt !== undefined) row.UpdatedAt = new Date(changes.updatedAt);
  return row;
}

/**
 * Patients in SQL Server (dbo.Patients). The MRN comes from the column DEFAULT (a SEQUENCE), the
 * user link is unique through a filtered index, and writes are guarded by ROWVERSION, exactly
 * like the doctors repository. All values are parameters.
 */
export class SqlServerPatientRepository implements PatientRepository {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  async findById(id: string): Promise<PatientEntity | undefined> {
    if (!isGuid(id)) return undefined;
    const row = await this.run(() => this.db.selectFrom("Patients").selectAll().where("Id", "=", id).executeTakeFirst());
    return row === undefined ? undefined : toEntity(row);
  }

  async findByUserId(userId: string): Promise<PatientEntity | undefined> {
    const row = await this.run(() => this.db.selectFrom("Patients").selectAll().where("UserId", "=", userId).executeTakeFirst());
    return row === undefined ? undefined : toEntity(row);
  }

  async findPage({ page, pageSize, search, sortBy, sortOrder }: PatientListQuery): Promise<PageResult<PatientEntity>> {
    let filtered = this.db.selectFrom("Patients");
    if (search !== undefined) {
      const criteria = classifyPatientSearch(search);
      if (criteria.kind === "mrn") filtered = filtered.where("Mrn", "=", criteria.value);
      else if (criteria.kind === "phone") filtered = filtered.where("Phone", "=", criteria.value);
      else {
        const pattern = `%${escapeLikePattern(criteria.value)}%`;
        filtered = filtered.where((eb) => eb.or([eb("FirstName", "like", pattern), eb("LastName", "like", pattern)]));
      }
    }
    const [count, rows] = await this.run(() =>
      Promise.all([
        filtered.select((eb) => eb.fn.countAll<number>().as("total")).executeTakeFirstOrThrow(),
        filtered
          .selectAll()
          .orderBy(SORT_COLUMNS[sortBy], sortOrder)
          .orderBy("Id", "asc")
          .offset(pageOffset({ page, pageSize }))
          .fetch(pageSize)
          .execute(),
      ]),
    );
    return { items: rows.map(toEntity), totalRecords: Number(count.total) };
  }

  async findByPhone(phone: string, limit: number): Promise<PatientEntity[]> {
    const top = topLimit(limit);
    const rows = await this.run(() =>
      this.db
        .selectFrom("Patients")
        .selectAll()
        .where("Phone", "=", phone)
        .orderBy("LastName")
        .orderBy("FirstName")
        .orderBy("Id")
        .top(top)
        .execute(),
    );
    return rows.map(toEntity);
  }

  async create(input: NewPatient): Promise<PatientEntity> {
    const row = await this.run(() =>
      this.db.insertInto("Patients").values(toInsertRow(input)).outputAll("inserted").executeTakeFirstOrThrow(),
    );
    return toEntity(row);
  }

  async update(id: string, changes: PatientChanges, expectedVersions?: readonly string[]): Promise<PatientEntity | undefined> {
    if (!isGuid(id)) return undefined;
    const columns = toUpdateRow(changes);
    const versions = expectedVersions === undefined ? undefined : toRowVersions(expectedVersions);

    if (Object.keys(columns).length === 0 || (versions !== undefined && versions.length === 0)) {
      const current = await this.findById(id);
      if (current !== undefined && expectedVersions !== undefined && !expectedVersions.some((v) => v.toUpperCase() === current.version)) {
        throw new VersionMismatchError();
      }
      return current;
    }

    const row = await this.run(() => {
      let query = this.db.updateTable("Patients").set(columns).outputAll("inserted").where("Id", "=", id);
      if (versions !== undefined) query = query.where("RowVersion", "in", versions);
      return query.executeTakeFirst();
    });
    if (row !== undefined) return toEntity(row);
    return this.missingOrMismatch(id, versions);
  }

  async delete(id: string, expectedVersions?: readonly string[]): Promise<boolean> {
    if (!isGuid(id)) return false;
    const versions = expectedVersions === undefined ? undefined : toRowVersions(expectedVersions);
    if (versions !== undefined && versions.length === 0) {
      await this.missingOrMismatch(id, versions);
      return false;
    }
    const result = await this.run(() => {
      let query = this.db.deleteFrom("Patients").where("Id", "=", id);
      if (versions !== undefined) query = query.where("RowVersion", "in", versions);
      return query.executeTakeFirst();
    });
    if (result.numDeletedRows > 0n) return true;
    await this.missingOrMismatch(id, versions);
    return false;
  }

  /** Zero rows written: the record is gone (→ undefined) or its version moved on (→ 412). */
  private async missingOrMismatch(id: string, versions: readonly Buffer[] | undefined): Promise<undefined> {
    if (versions === undefined) return undefined;
    const exists = await this.run(() => this.db.selectFrom("Patients").select("Id").where("Id", "=", id).executeTakeFirst());
    if (exists !== undefined) throw new VersionMismatchError();
    return undefined;
  }

  private run<T>(query: () => Promise<T>): Promise<T> {
    return runQuery(query, UNIQUE_CONSTRAINT_FIELDS);
  }
}

function toAccessEntry(row: Selectable<PhiAccessLogTable>): PhiAccessEntry {
  const roles = row.ActorRoles === "" ? [] : row.ActorRoles.split(",");
  if (!isMaskedField(row.Field) || !isAction(row.Action) || !roles.every(isRole)) {
    throw new Error("dbo.PhiAccessLog contains an unknown field, action or role");
  }
  return {
    id: Number(row.Id),
    patientId: row.PatientId.toLowerCase(),
    field: row.Field,
    action: row.Action,
    actorId: row.ActorId,
    actorRoles: roles,
    requestId: row.RequestId,
    accessedAt: row.AccessedAt.toISOString(),
  };
}

/** dbo.PhiAccessLog: INSERT and SELECT only. Production should also DENY UPDATE, DELETE to the app login. */
export class SqlServerPhiAccessLogRepository implements PhiAccessLogRepository {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  async record(entry: Omit<PhiAccessEntry, "id">): Promise<PhiAccessEntry> {
    const row = await runQuery(() =>
      this.db
        .insertInto("PhiAccessLog")
        .values({
          PatientId: entry.patientId,
          Field: entry.field,
          Action: entry.action,
          ActorId: entry.actorId,
          ActorRoles: entry.actorRoles.join(","),
          RequestId: entry.requestId,
          AccessedAt: new Date(entry.accessedAt),
        })
        .outputAll("inserted")
        .executeTakeFirstOrThrow(),
    );
    return toAccessEntry(row);
  }

  async findPageForPatient(patientId: string, page: PageRequest): Promise<PageResult<PhiAccessEntry>> {
    if (!isGuid(patientId)) return { items: [], totalRecords: 0 };
    const filtered = this.db.selectFrom("PhiAccessLog").where("PatientId", "=", patientId);
    const [count, rows] = await runQuery(() =>
      Promise.all([
        filtered.select((eb) => eb.fn.countAll<number>().as("total")).executeTakeFirstOrThrow(),
        filtered
          .selectAll()
          .orderBy("AccessedAt", "desc")
          .orderBy("Id", "desc")
          .offset(pageOffset(page))
          .fetch(page.pageSize)
          .execute(),
      ]),
    );
    return { items: rows.map(toAccessEntry), totalRecords: Number(count.total) };
  }
}
