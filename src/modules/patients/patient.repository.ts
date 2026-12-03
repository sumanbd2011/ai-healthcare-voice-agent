import { randomUUID } from "node:crypto";

import { nextVersion } from "../../repositories/memory-version.js";
import { DuplicateKeyError, VersionMismatchError } from "../../repositories/repository-errors.js";
import type { SortOrder } from "../../utils/common-schemas.js";
import { paginateArray, type PageRequest, type PageResult } from "../../utils/pagination.js";
import { formatMrn, type PatientSortField } from "./patient.constants.js";
import type { PatientEntity, PhiAccessEntry } from "./patient.entity.js";

export interface PatientListQuery {
  page: number;
  pageSize: number;
  search?: string | undefined;
  sortBy: PatientSortField;
  sortOrder: SortOrder;
}

/** The repository assigns `id`, `mrn` and `version`. */
export type NewPatient = Omit<PatientEntity, "id" | "mrn" | "version">;
export type PatientChanges = Partial<NewPatient>;

/** What a search string means. Shared by both implementations, so they interpret it identically. */
export type PatientSearch = { kind: "mrn"; value: string } | { kind: "phone"; value: string } | { kind: "name"; value: string };

export function classifyPatientSearch(search: string): PatientSearch {
  if (/^mrn-\d+$/i.test(search)) return { kind: "mrn", value: search.toUpperCase() };
  if (/^\+[1-9]\d{7,14}$/.test(search)) return { kind: "phone", value: search };
  return { kind: "name", value: search };
}

/**
 * Data-access contract for patients (tests/contracts/patient-repository.contract.ts).
 * `userId` is unique when set → DuplicateKeyError("userId"). If-Match versions as for doctors.
 * A missing record is `undefined` / `false`, never an error.
 */
export interface PatientRepository {
  findById(id: string): Promise<PatientEntity | undefined>;
  findByUserId(userId: string): Promise<PatientEntity | undefined>;
  findPage(query: PatientListQuery): Promise<PageResult<PatientEntity>>;
  /** Every patient with exactly this phone, by last name, first name, id. At most `limit`. */
  findByPhone(phone: string, limit: number): Promise<PatientEntity[]>;
  create(input: NewPatient): Promise<PatientEntity>;
  update(id: string, changes: PatientChanges, expectedVersions?: readonly string[]): Promise<PatientEntity | undefined>;
  delete(id: string, expectedVersions?: readonly string[]): Promise<boolean>;
}

/**
 * Append-only audit trail of PHI access. It has no update or delete on purpose, and entries
 * outlive the patient record (no foreign key), so a deleted record's access history remains.
 */
export interface PhiAccessLogRepository {
  record(entry: Omit<PhiAccessEntry, "id">): Promise<PhiAccessEntry>;
  /** Newest first. */
  findPageForPatient(patientId: string, page: PageRequest): Promise<PageResult<PhiAccessEntry>>;
}

const collator = new Intl.Collator("en", { sensitivity: "base", numeric: true });
const byName = (a: PatientEntity, b: PatientEntity) =>
  collator.compare(a.lastName, b.lastName) || collator.compare(a.firstName, b.firstName) || a.id.localeCompare(b.id);

function matches(patient: PatientEntity, search: PatientSearch): boolean {
  switch (search.kind) {
    case "mrn":
      return patient.mrn === search.value;
    case "phone":
      return patient.phone === search.value;
    case "name": {
      const needle = search.value.toLowerCase();
      return patient.firstName.toLowerCase().includes(needle) || patient.lastName.toLowerCase().includes(needle);
    }
  }
}

/**
 * In-memory twin of SqlServerPatientRepository, for development and unit tests (fictional data
 * only). Each check-then-write runs without an `await` in between, so it is atomic.
 */
export class InMemoryPatientRepository implements PatientRepository {
  private readonly records = new Map<string, PatientEntity>();
  /** Like the SQL SEQUENCE: never reused, even after a delete. */
  private lastMrn = 0;

  async findById(id: string): Promise<PatientEntity | undefined> {
    const record = this.records.get(id.toLowerCase());
    return record === undefined ? undefined : structuredClone(record);
  }

  async findByUserId(userId: string): Promise<PatientEntity | undefined> {
    for (const patient of this.records.values()) {
      if (patient.userId === userId) return structuredClone(patient);
    }
    return undefined;
  }

  async findPage({ page, pageSize, search, sortBy, sortOrder }: PatientListQuery): Promise<PageResult<PatientEntity>> {
    const criteria = search === undefined ? undefined : classifyPatientSearch(search);
    const direction = sortOrder === "asc" ? 1 : -1;
    const found = [...this.records.values()]
      .filter((patient) => criteria === undefined || matches(patient, criteria))
      .sort((a, b) => direction * collator.compare(a[sortBy], b[sortBy]) || a.id.localeCompare(b.id))
      .map((patient) => structuredClone(patient));
    return paginateArray(found, { page, pageSize });
  }

  async findByPhone(phone: string, limit: number): Promise<PatientEntity[]> {
    return [...this.records.values()]
      .filter((patient) => patient.phone === phone)
      .sort(byName)
      .slice(0, limit)
      .map((patient) => structuredClone(patient));
  }

  async create(input: NewPatient): Promise<PatientEntity> {
    this.assertUniqueUserId(input.userId);
    this.lastMrn += 1;
    const record: PatientEntity = { ...structuredClone(input), id: randomUUID(), mrn: formatMrn(this.lastMrn), version: nextVersion() };
    this.records.set(record.id, record);
    return structuredClone(record);
  }

  async update(id: string, changes: PatientChanges, expectedVersions?: readonly string[]): Promise<PatientEntity | undefined> {
    const existing = this.records.get(id.toLowerCase());
    if (existing === undefined) return undefined;
    this.assertVersion(existing, expectedVersions);
    if (Object.values(changes).every((value) => value === undefined)) return structuredClone(existing);
    if (changes.userId !== undefined) this.assertUniqueUserId(changes.userId, existing.id);

    const updated: PatientEntity = { ...existing, ...structuredClone(changes), id: existing.id, mrn: existing.mrn, version: nextVersion() };
    this.records.set(existing.id, updated);
    return structuredClone(updated);
  }

  async delete(id: string, expectedVersions?: readonly string[]): Promise<boolean> {
    const existing = this.records.get(id.toLowerCase());
    if (existing === undefined) return false;
    this.assertVersion(existing, expectedVersions);
    return this.records.delete(existing.id);
  }

  /** The in-memory twin of UX_Patients_UserId (filtered: many NULLs allowed; case-sensitive like BIN2). */
  private assertUniqueUserId(userId: string | null, excludeId?: string): void {
    if (userId === null) return;
    for (const patient of this.records.values()) {
      if (patient.id !== excludeId && patient.userId === userId) throw new DuplicateKeyError("userId");
    }
  }

  private assertVersion(existing: PatientEntity, expectedVersions: readonly string[] | undefined): void {
    if (expectedVersions === undefined) return;
    if (!expectedVersions.some((version) => version.toUpperCase() === existing.version)) throw new VersionMismatchError();
  }
}

export class InMemoryPhiAccessLogRepository implements PhiAccessLogRepository {
  private readonly entries: PhiAccessEntry[] = [];

  async record(entry: Omit<PhiAccessEntry, "id">): Promise<PhiAccessEntry> {
    const stored: PhiAccessEntry = { ...structuredClone(entry), patientId: entry.patientId.toLowerCase(), id: this.entries.length + 1 };
    this.entries.push(stored);
    return structuredClone(stored);
  }

  async findPageForPatient(patientId: string, page: PageRequest): Promise<PageResult<PhiAccessEntry>> {
    const key = patientId.toLowerCase();
    const newestFirst = this.entries
      .filter((entry) => entry.patientId === key)
      .sort((a, b) => b.accessedAt.localeCompare(a.accessedAt) || b.id - a.id)
      .map((entry) => structuredClone(entry));
    return paginateArray(newestFirst, page);
  }
}
