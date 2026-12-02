import type { Repository } from "../../interfaces/repository.interface.js";
import { InMemoryRepository } from "../../repositories/in-memory.repository.js";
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

/**
 * Data-access contract for doctors. The service depends on THIS interface, so the
 * in-memory implementation can be swapped for SQL Server without touching the service.
 * A SQL implementation would translate `findPage` into WHERE / ORDER BY / OFFSET FETCH.
 */
export interface DoctorRepository extends Repository<DoctorEntity> {
  findPage(query: DoctorListQuery): Promise<PageResult<DoctorEntity>>;
  findByEmail(email: string): Promise<DoctorEntity | undefined>;
  findByLicenseNumber(licenseNumber: string): Promise<DoctorEntity | undefined>;
}

const collator = new Intl.Collator("en", { sensitivity: "base", numeric: true });

function compareBy(field: DoctorSortField, a: DoctorEntity, b: DoctorEntity): number {
  const left = a[field];
  const right = b[field];
  return typeof left === "number" && typeof right === "number"
    ? left - right
    : collator.compare(String(left), String(right));
}

export class InMemoryDoctorRepository extends InMemoryRepository<DoctorEntity> implements DoctorRepository {
  async findPage({ page, pageSize, search, specialization, sortBy, sortOrder }: DoctorListQuery) {
    const needle = search?.toLowerCase();
    const direction = sortOrder === "asc" ? 1 : -1;

    const matches = (await this.findAll())
      .filter((doctor) => specialization === undefined || doctor.specialization === specialization)
      .filter(
        (doctor) =>
          needle === undefined ||
          [doctor.firstName, doctor.lastName, doctor.email].some((value) => value.toLowerCase().includes(needle)),
      )
      // Tie-break on id so the order is stable and pages never overlap or skip records.
      .sort((a, b) => direction * compareBy(sortBy, a, b) || a.id.localeCompare(b.id));

    return paginateArray(matches, { page, pageSize });
  }

  async findByEmail(email: string): Promise<DoctorEntity | undefined> {
    return (await this.findAll()).find((doctor) => doctor.email === email.toLowerCase());
  }

  async findByLicenseNumber(licenseNumber: string): Promise<DoctorEntity | undefined> {
    return (await this.findAll()).find((doctor) => doctor.licenseNumber === licenseNumber.toUpperCase());
  }
}
