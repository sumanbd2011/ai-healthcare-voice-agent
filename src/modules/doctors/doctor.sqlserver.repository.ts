import type { Insertable, Kysely, Selectable, Updateable } from "kysely";

import { DatabaseQueryError, getUniqueViolation } from "../../infrastructure/database/database-errors.js";
import type { Database, DoctorsTable } from "../../infrastructure/database/database.types.js";
import { escapeLikePattern, fromRowVersion, isGuid, toRowVersions } from "../../infrastructure/database/query-helpers.js";
import { DuplicateKeyError, VersionMismatchError } from "../../repositories/repository-errors.js";
import { pageOffset, type PageResult } from "../../utils/pagination.js";
import { SPECIALIZATIONS, type DoctorSortField, type Specialization } from "./doctor.constants.js";
import type { DoctorEntity } from "./doctor.entity.js";
import type { DoctorChanges, DoctorListQuery, DoctorRepository, NewDoctor } from "./doctor.repository.js";

/** Allow-list: the ONLY column names a client's `sortBy` can turn into. User text never reaches ORDER BY. */
const SORT_COLUMNS = {
  lastName: "LastName",
  firstName: "FirstName",
  specialization: "Specialization",
  yearsOfExperience: "YearsOfExperience",
  createdAt: "CreatedAt",
} as const satisfies Record<DoctorSortField, keyof DoctorsTable>;

/** Unique constraints of dbo.Doctors → the entity field reported in DuplicateKeyError (and the 409). */
const UNIQUE_CONSTRAINT_FIELDS: Readonly<Record<string, keyof DoctorEntity>> = {
  UQ_Doctors_Email: "email",
  UQ_Doctors_LicenseNumber: "licenseNumber",
};

function isSpecialization(value: string): value is Specialization {
  return (SPECIALIZATIONS as readonly string[]).includes(value);
}

/** Row → entity. Explicit field copying, like the DTO mappers. */
function toEntity(row: Selectable<DoctorsTable>): DoctorEntity {
  // CK_Doctors_Specialization guarantees this; the check keeps the type honest without a cast.
  if (!isSpecialization(row.Specialization)) throw new Error("dbo.Doctors contains an unknown specialization");
  return {
    // UNIQUEIDENTIFIER comes back uppercase; the API always uses lowercase ids.
    id: row.Id.toLowerCase(),
    firstName: row.FirstName,
    lastName: row.LastName,
    email: row.Email,
    phone: row.Phone,
    specialization: row.Specialization,
    licenseNumber: row.LicenseNumber,
    yearsOfExperience: row.YearsOfExperience,
    isAcceptingNewPatients: row.IsAcceptingNewPatients,
    internalNotes: row.InternalNotes,
    createdAt: row.CreatedAt.toISOString(),
    updatedAt: row.UpdatedAt.toISOString(),
    version: fromRowVersion(row.RowVersion),
  };
}

function toInsertRow(input: NewDoctor): Insertable<DoctorsTable> {
  return {
    FirstName: input.firstName,
    LastName: input.lastName,
    Email: input.email,
    Phone: input.phone,
    Specialization: input.specialization,
    LicenseNumber: input.licenseNumber,
    YearsOfExperience: input.yearsOfExperience,
    IsAcceptingNewPatients: input.isAcceptingNewPatients,
    InternalNotes: input.internalNotes,
    // The service owns the clock (injectable `now`), so its timestamps are written, not the column defaults.
    CreatedAt: new Date(input.createdAt),
    UpdatedAt: new Date(input.updatedAt),
  };
}

/** Only the fields present in `changes`; an absent field is left untouched. */
function toUpdateRow(changes: DoctorChanges): Updateable<DoctorsTable> {
  const row: Updateable<DoctorsTable> = {};
  if (changes.firstName !== undefined) row.FirstName = changes.firstName;
  if (changes.lastName !== undefined) row.LastName = changes.lastName;
  if (changes.email !== undefined) row.Email = changes.email;
  if (changes.phone !== undefined) row.Phone = changes.phone;
  if (changes.specialization !== undefined) row.Specialization = changes.specialization;
  if (changes.licenseNumber !== undefined) row.LicenseNumber = changes.licenseNumber;
  if (changes.yearsOfExperience !== undefined) row.YearsOfExperience = changes.yearsOfExperience;
  if (changes.isAcceptingNewPatients !== undefined) row.IsAcceptingNewPatients = changes.isAcceptingNewPatients;
  if (changes.internalNotes !== undefined) row.InternalNotes = changes.internalNotes;
  if (changes.createdAt !== undefined) row.CreatedAt = new Date(changes.createdAt);
  if (changes.updatedAt !== undefined) row.UpdatedAt = new Date(changes.updatedAt);
  return row;
}

/**
 * Doctors in SQL Server (dbo.Doctors). Same behavior as InMemoryDoctorRepository, but the
 * DATABASE enforces the rules: UNIQUE constraints for email/license (no race window), and
 * ROWVERSION for optimistic concurrency (`UPDATE ... WHERE Id = @id AND RowVersion = @v`).
 * Every value travels as a query parameter; nothing is concatenated into SQL.
 */
export class SqlServerDoctorRepository implements DoctorRepository {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  async findById(id: string): Promise<DoctorEntity | undefined> {
    // A non-GUID can't exist; returning early also avoids SQL Server's conversion error.
    if (!isGuid(id)) return undefined;
    const row = await this.run(() => this.db.selectFrom("Doctors").selectAll().where("Id", "=", id).executeTakeFirst());
    return row === undefined ? undefined : toEntity(row);
  }

  async findPage({ page, pageSize, search, specialization, sortBy, sortOrder }: DoctorListQuery): Promise<PageResult<DoctorEntity>> {
    let filtered = this.db.selectFrom("Doctors");
    if (specialization !== undefined) filtered = filtered.where("Specialization", "=", specialization);
    if (search !== undefined) {
      // The default collation (..._CI_AS) makes LIKE case-insensitive, like the in-memory search.
      const pattern = `%${escapeLikePattern(search)}%`;
      filtered = filtered.where((eb) =>
        eb.or([eb("FirstName", "like", pattern), eb("LastName", "like", pattern), eb("Email", "like", pattern)]),
      );
    }

    // Two round trips (count + page) on two pooled connections, in parallel. They are not one
    // snapshot: a concurrent insert can make the total differ by one, which is fine for a list.
    const [count, rows] = await this.run(() =>
      Promise.all([
        filtered.select((eb) => eb.fn.countAll<number>().as("total")).executeTakeFirstOrThrow(),
        filtered
          .selectAll()
          .orderBy(SORT_COLUMNS[sortBy], sortOrder)
          // Tie-break on the primary key, so equal sort values keep a stable order across pages.
          .orderBy("Id", "asc")
          .offset(pageOffset({ page, pageSize }))
          .fetch(pageSize)
          .execute(),
      ]),
    );
    return { items: rows.map(toEntity), totalRecords: Number(count.total) };
  }

  async findByEmail(email: string): Promise<DoctorEntity | undefined> {
    const row = await this.run(() => this.db.selectFrom("Doctors").selectAll().where("Email", "=", email).executeTakeFirst());
    return row === undefined ? undefined : toEntity(row);
  }

  async findByLicenseNumber(licenseNumber: string): Promise<DoctorEntity | undefined> {
    const row = await this.run(() =>
      this.db.selectFrom("Doctors").selectAll().where("LicenseNumber", "=", licenseNumber).executeTakeFirst(),
    );
    return row === undefined ? undefined : toEntity(row);
  }

  async create(input: NewDoctor): Promise<DoctorEntity> {
    const row = await this.run(() =>
      this.db.insertInto("Doctors").values(toInsertRow(input)).outputAll("inserted").executeTakeFirstOrThrow(),
    );
    return toEntity(row);
  }

  async update(id: string, changes: DoctorChanges, expectedVersions?: readonly string[]): Promise<DoctorEntity | undefined> {
    if (!isGuid(id)) return undefined;
    const columns = toUpdateRow(changes);
    const versions = expectedVersions === undefined ? undefined : toRowVersions(expectedVersions);

    // Nothing to write, or no version could possibly match: decide from the current row.
    if (Object.keys(columns).length === 0 || (versions !== undefined && versions.length === 0)) {
      const current = await this.findById(id);
      if (current !== undefined) this.assertVersion(current, expectedVersions);
      return current;
    }

    // One atomic statement: the version check and the write cannot be separated by another writer.
    const row = await this.run(() => {
      let query = this.db.updateTable("Doctors").set(columns).outputAll("inserted").where("Id", "=", id);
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
      let query = this.db.deleteFrom("Doctors").where("Id", "=", id);
      if (versions !== undefined) query = query.where("RowVersion", "in", versions);
      return query.executeTakeFirst();
    });
    if (result.numDeletedRows > 0n) return true;
    await this.missingOrMismatch(id, versions);
    return false;
  }

  // -------------------------------------------------------------------------

  /** Zero rows were written: the record is gone (→ undefined) or its version moved on (→ 412). */
  private async missingOrMismatch(id: string, versions: readonly Buffer[] | undefined): Promise<undefined> {
    if (versions === undefined) return undefined;
    const exists = await this.run(() => this.db.selectFrom("Doctors").select("Id").where("Id", "=", id).executeTakeFirst());
    if (exists !== undefined) throw new VersionMismatchError();
    return undefined;
  }

  private assertVersion(current: DoctorEntity, expectedVersions: readonly string[] | undefined): void {
    if (expectedVersions === undefined) return;
    if (!expectedVersions.some((version) => version.toUpperCase() === current.version)) throw new VersionMismatchError();
  }

  /** Runs a query and translates driver errors: duplicate keys → DuplicateKeyError, anything else → a log-safe error. */
  private async run<T>(query: () => Promise<T>): Promise<T> {
    try {
      return await query();
    } catch (error) {
      const constraint = getUniqueViolation(error);
      const field = constraint === undefined ? undefined : UNIQUE_CONSTRAINT_FIELDS[constraint];
      if (field !== undefined) throw new DuplicateKeyError(field);
      throw new DatabaseQueryError(error);
    }
  }
}
