import { randomUUID } from "node:crypto";

import { DuplicateKeyError, VersionMismatchError } from "../../repositories/repository-errors.js";
import type { SortOrder } from "../../utils/common-schemas.js";
import { paginateArray, type PageResult } from "../../utils/pagination.js";
import type { DoctorSortField, Specialization } from "./doctor.constants.js";
import type { DoctorEntity } from "./doctor.entity.js";

export interface DoctorListQuery {
  page: number;
  pageSize: number;
  search?: string | undefined;
  specialization?: Specialization | undefined;
  sortBy: DoctorSortField;
  sortOrder: SortOrder;
}

/** What a caller provides to create a doctor: the repository assigns `id` and `version`. */
export type NewDoctor = Omit<DoctorEntity, "id" | "version">;

/** Fields a caller may change; `id` and `version` are never written by callers. */
export type DoctorChanges = Partial<NewDoctor>;

/**
 * Data-access contract for doctors. The service depends on THIS interface; the in-memory
 * and SQL Server implementations must behave identically, which the shared contract
 * tests (tests/contracts/doctor-repository.contract.ts) prove.
 *
 * Unique rules (email, license number; case-insensitive) → `DuplicateKeyError`.
 * `expectedVersions` (from If-Match) → write only if the current version is one of them,
 * otherwise `VersionMismatchError`. A missing record is `undefined` / `false`, never an error.
 */
export interface DoctorRepository {
  findById(id: string): Promise<DoctorEntity | undefined>;
  findPage(query: DoctorListQuery): Promise<PageResult<DoctorEntity>>;
  findByEmail(email: string): Promise<DoctorEntity | undefined>;
  findByLicenseNumber(licenseNumber: string): Promise<DoctorEntity | undefined>;
  create(input: NewDoctor): Promise<DoctorEntity>;
  update(id: string, changes: DoctorChanges, expectedVersions?: readonly string[]): Promise<DoctorEntity | undefined>;
  delete(id: string, expectedVersions?: readonly string[]): Promise<boolean>;
}

const collator = new Intl.Collator("en", { sensitivity: "base", numeric: true });

function compareBy(field: DoctorSortField, a: DoctorEntity, b: DoctorEntity): number {
  const left = a[field];
  const right = b[field];
  return typeof left === "number" && typeof right === "number"
    ? left - right
    : collator.compare(String(left), String(right));
}

/** Same shape as SQL Server's ROWVERSION (8 bytes as hex) and, like it, unique per process. */
let lastVersion = 0n;
function nextVersion(): string {
  lastVersion += 1n;
  return lastVersion.toString(16).toUpperCase().padStart(16, "0");
}

const sameText = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * In-memory implementation for development and unit tests. Data is lost on restart and it
 * must never hold real patient data. Every check-then-write below runs without an `await`
 * in between, so on Node's single thread it is atomic, like the database constraints.
 */
export class InMemoryDoctorRepository implements DoctorRepository {
  private readonly records = new Map<string, DoctorEntity>();

  async findById(id: string): Promise<DoctorEntity | undefined> {
    const record = this.records.get(id.toLowerCase());
    return record === undefined ? undefined : structuredClone(record);
  }

  async findPage({ page, pageSize, search, specialization, sortBy, sortOrder }: DoctorListQuery) {
    const needle = search?.toLowerCase();
    const direction = sortOrder === "asc" ? 1 : -1;

    const matches = [...this.records.values()]
      .filter((doctor) => specialization === undefined || doctor.specialization === specialization)
      .filter(
        (doctor) =>
          needle === undefined ||
          [doctor.firstName, doctor.lastName, doctor.email].some((value) => value.toLowerCase().includes(needle)),
      )
      // Tie-break on id so the order is stable and pages never overlap or skip records.
      .sort((a, b) => direction * compareBy(sortBy, a, b) || a.id.localeCompare(b.id))
      .map((doctor) => structuredClone(doctor));

    return paginateArray(matches, { page, pageSize });
  }

  async findByEmail(email: string): Promise<DoctorEntity | undefined> {
    return this.findOne((doctor) => sameText(doctor.email, email));
  }

  async findByLicenseNumber(licenseNumber: string): Promise<DoctorEntity | undefined> {
    return this.findOne((doctor) => sameText(doctor.licenseNumber, licenseNumber));
  }

  async create(input: NewDoctor): Promise<DoctorEntity> {
    this.assertUnique(input);
    const record: DoctorEntity = { ...structuredClone(input), id: randomUUID(), version: nextVersion() };
    this.records.set(record.id, record);
    return structuredClone(record);
  }

  async update(id: string, changes: DoctorChanges, expectedVersions?: readonly string[]) {
    const existing = this.records.get(id.toLowerCase());
    if (existing === undefined) return undefined;
    this.assertVersion(existing, expectedVersions);
    // Nothing to write: like the SQL implementation, no write means no new version.
    if (Object.values(changes).every((value) => value === undefined)) return structuredClone(existing);
    this.assertUnique(changes, existing.id);

    const updated: DoctorEntity = { ...existing, ...structuredClone(changes), id: existing.id, version: nextVersion() };
    this.records.set(existing.id, updated);
    return structuredClone(updated);
  }

  async delete(id: string, expectedVersions?: readonly string[]): Promise<boolean> {
    const existing = this.records.get(id.toLowerCase());
    if (existing === undefined) return false;
    this.assertVersion(existing, expectedVersions);
    return this.records.delete(existing.id);
  }

  // -------------------------------------------------------------------------

  private findOne(predicate: (doctor: DoctorEntity) => boolean): DoctorEntity | undefined {
    for (const doctor of this.records.values()) {
      if (predicate(doctor)) return structuredClone(doctor);
    }
    return undefined;
  }

  /** The in-memory twin of UQ_Doctors_Email / UQ_Doctors_LicenseNumber (case-insensitive collation). */
  private assertUnique(values: DoctorChanges, excludeId?: string): void {
    for (const doctor of this.records.values()) {
      if (doctor.id === excludeId) continue;
      if (values.email !== undefined && sameText(doctor.email, values.email)) throw new DuplicateKeyError("email");
      if (values.licenseNumber !== undefined && sameText(doctor.licenseNumber, values.licenseNumber)) {
        throw new DuplicateKeyError("licenseNumber");
      }
    }
  }

  private assertVersion(existing: DoctorEntity, expectedVersions: readonly string[] | undefined): void {
    if (expectedVersions === undefined) return;
    if (!expectedVersions.some((version) => version.toUpperCase() === existing.version)) throw new VersionMismatchError();
  }
}
