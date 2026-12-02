import type { AuthenticatedUser } from "../../interfaces/auth.interface.js";
import type { PaginationMeta } from "../../types/api-response.types.js";
import { AppError } from "../../utils/app-error.js";
import { logger } from "../../utils/logger.js";
import { buildPaginationMeta } from "../../utils/pagination.js";
import { DOCTOR_SELF_EDITABLE_FIELDS } from "./doctor.constants.js";
import type { DoctorEntity } from "./doctor.entity.js";
import { toDoctorResponse } from "./doctor.mapper.js";
import type { DoctorRepository } from "./doctor.repository.js";
import type {
  CreateDoctorDto,
  DoctorResponseDto,
  ListDoctorsQueryDto,
  PatchDoctorDto,
  ReplaceDoctorDto,
} from "./doctor.schemas.js";

export interface DoctorPage {
  items: DoctorResponseDto[];
  pagination: PaginationMeta;
}

/**
 * Business rules for doctors. Knows nothing about HTTP: it receives validated DTOs
 * and the acting user, and returns DTOs or throws AppErrors.
 */
export class DoctorService {
  private readonly repository: DoctorRepository;
  private readonly now: () => Date;

  constructor(repository: DoctorRepository, now: () => Date = () => new Date()) {
    this.repository = repository;
    this.now = now;
  }

  async list(query: ListDoctorsQueryDto, actor: AuthenticatedUser): Promise<DoctorPage> {
    const { items, totalRecords } = await this.repository.findPage(query);
    return {
      items: items.map((doctor) => toDoctorResponse(doctor, actor)),
      pagination: buildPaginationMeta(totalRecords, query),
    };
  }

  async getById(id: string, actor: AuthenticatedUser): Promise<DoctorResponseDto> {
    return toDoctorResponse(await this.findOrThrow(id), actor);
  }

  async create(input: CreateDoctorDto, actor: AuthenticatedUser): Promise<DoctorResponseDto> {
    await this.assertUnique(input.email, input.licenseNumber);
    const timestamp = this.now().toISOString();
    const created = await this.repository.create({ ...input, createdAt: timestamp, updatedAt: timestamp });

    logger.info("Doctor created", { doctorId: created.id, actorId: actor.id });
    return toDoctorResponse(created, actor);
  }

  /** PUT: replaces every client-editable field. Does not create missing records (no upsert). */
  async replace(id: string, input: ReplaceDoctorDto, actor: AuthenticatedUser): Promise<DoctorResponseDto> {
    const existing = await this.findOrThrow(id);
    await this.assertUnique(input.email, input.licenseNumber, id);

    const updated = await this.repository.update(id, {
      ...input,
      createdAt: existing.createdAt,
      updatedAt: this.now().toISOString(),
    });
    logger.info("Doctor replaced", { doctorId: id, actorId: actor.id });
    return toDoctorResponse(this.ensureFound(updated, id), actor);
  }

  /**
   * PATCH: changes only the provided fields.
   * Admins may change anything. A doctor may change only their OWN profile, and only
   * the self-editable fields: resource-level authorization that a role check alone can't express.
   */
  async update(id: string, changes: PatchDoctorDto, actor: AuthenticatedUser): Promise<DoctorResponseDto> {
    if (!actor.roles.includes("admin")) {
      this.assertDoctorCanSelfEdit(id, changes, actor);
    }

    await this.findOrThrow(id);
    if (changes.email !== undefined || changes.licenseNumber !== undefined) {
      await this.assertUnique(changes.email, changes.licenseNumber, id);
    }

    const updated = await this.repository.update(id, { ...changes, updatedAt: this.now().toISOString() });
    logger.info("Doctor updated", { doctorId: id, actorId: actor.id, fields: Object.keys(changes) });
    return toDoctorResponse(this.ensureFound(updated, id), actor);
  }

  async delete(id: string, actor: AuthenticatedUser): Promise<void> {
    const deleted = await this.repository.delete(id);
    if (!deleted) throw this.notFound(id);
    logger.info("Doctor deleted", { doctorId: id, actorId: actor.id });
  }

  // -------------------------------------------------------------------------

  private assertDoctorCanSelfEdit(id: string, changes: PatchDoctorDto, actor: AuthenticatedUser): void {
    // Checked BEFORE loading the record, so a 403-vs-404 difference can't reveal
    // which doctor IDs exist. (Simplification: the doctor's user ID equals the doctor ID.)
    if (!actor.roles.includes("doctor") || actor.id !== id) {
      throw AppError.forbidden("Doctors can only update their own profile");
    }
    const allowed: readonly string[] = DOCTOR_SELF_EDITABLE_FIELDS;
    const disallowedFields = Object.keys(changes).filter((field) => !allowed.includes(field));
    if (disallowedFields.length > 0) {
      throw AppError.forbidden(`Doctors may only update: ${DOCTOR_SELF_EDITABLE_FIELDS.join(", ")}`, {
        disallowedFields,
      });
    }
  }

  private async assertUnique(email: string | undefined, licenseNumber: string | undefined, excludeId?: string) {
    // NOTE: check-then-write is not atomic. With SQL Server, UNIQUE constraints are the
    // real guarantee; this check only produces a friendly 409 in the common case.
    if (email !== undefined) {
      const owner = await this.repository.findByEmail(email);
      if (owner !== undefined && owner.id !== excludeId) {
        throw AppError.conflict("A doctor with this email already exists", { field: "email" });
      }
    }
    if (licenseNumber !== undefined) {
      const owner = await this.repository.findByLicenseNumber(licenseNumber);
      if (owner !== undefined && owner.id !== excludeId) {
        throw AppError.conflict("A doctor with this license number already exists", { field: "licenseNumber" });
      }
    }
  }

  private async findOrThrow(id: string): Promise<DoctorEntity> {
    return this.ensureFound(await this.repository.findById(id), id);
  }

  private ensureFound(doctor: DoctorEntity | undefined, id: string): DoctorEntity {
    if (doctor === undefined) throw this.notFound(id);
    return doctor;
  }

  private notFound(id: string): AppError {
    return AppError.notFound(`Doctor ${id} not found`);
  }
}
