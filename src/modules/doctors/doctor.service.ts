import type { AuthenticatedUser } from "../../interfaces/auth.interface.js";
import { DuplicateKeyError, VersionMismatchError } from "../../repositories/repository-errors.js";
import type { PaginationMeta } from "../../types/api-response.types.js";
import { AppError } from "../../utils/app-error.js";
import { expectedVersions, type IfMatch } from "../../utils/conditional-request.js";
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

/** One doctor plus its version token; the controller sends the version as the ETag header. */
export interface VersionedDoctor {
  doctor: DoctorResponseDto;
  version: string;
}

const DUPLICATE_MESSAGES: Readonly<Record<string, string>> = {
  email: "A doctor with this email already exists",
  licenseNumber: "A doctor with this license number already exists",
};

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

  async getById(id: string, actor: AuthenticatedUser): Promise<VersionedDoctor> {
    return this.versioned(await this.findOrThrow(id), actor);
  }

  async create(input: CreateDoctorDto, actor: AuthenticatedUser): Promise<VersionedDoctor> {
    await this.assertUnique(input.email, input.licenseNumber);
    const timestamp = this.now().toISOString();
    const created = await this.write(() => this.repository.create({ ...input, createdAt: timestamp, updatedAt: timestamp }));

    logger.info("Doctor created", { doctorId: created.id, actorId: actor.id });
    return this.versioned(created, actor);
  }

  /** PUT: replaces every client-editable field. Does not create missing records (no upsert). */
  async replace(id: string, input: ReplaceDoctorDto, actor: AuthenticatedUser, ifMatch?: IfMatch): Promise<VersionedDoctor> {
    const existing = await this.findOrThrow(id);
    this.assertPrecondition(existing, ifMatch);
    await this.assertUnique(input.email, input.licenseNumber, existing.id);

    const updated = await this.write(() =>
      this.repository.update(
        existing.id,
        { ...input, createdAt: existing.createdAt, updatedAt: this.now().toISOString() },
        expectedVersions(ifMatch),
      ),
    );
    logger.info("Doctor replaced", { doctorId: existing.id, actorId: actor.id });
    return this.versioned(this.ensureFound(updated, id), actor);
  }

  /**
   * PATCH: changes only the provided fields.
   * Admins may change anything. A doctor may change only their OWN profile, and only
   * the self-editable fields: resource-level authorization that a role check alone can't express.
   */
  async update(id: string, changes: PatchDoctorDto, actor: AuthenticatedUser, ifMatch?: IfMatch): Promise<VersionedDoctor> {
    if (!actor.roles.includes("admin")) {
      this.assertDoctorCanSelfEdit(id, changes, actor);
    }

    const existing = await this.findOrThrow(id);
    this.assertPrecondition(existing, ifMatch);
    if (changes.email !== undefined || changes.licenseNumber !== undefined) {
      await this.assertUnique(changes.email, changes.licenseNumber, existing.id);
    }

    const updated = await this.write(() =>
      this.repository.update(existing.id, { ...changes, updatedAt: this.now().toISOString() }, expectedVersions(ifMatch)),
    );
    logger.info("Doctor updated", { doctorId: existing.id, actorId: actor.id, fields: Object.keys(changes) });
    return this.versioned(this.ensureFound(updated, id), actor);
  }

  async delete(id: string, actor: AuthenticatedUser, ifMatch?: IfMatch): Promise<void> {
    const deleted = await this.write(() => this.repository.delete(id, expectedVersions(ifMatch)));
    if (!deleted) throw this.notFound(id);
    logger.info("Doctor deleted", { doctorId: id, actorId: actor.id });
  }

  // -------------------------------------------------------------------------

  private versioned(doctor: DoctorEntity, actor: AuthenticatedUser): VersionedDoctor {
    return { doctor: toDoctorResponse(doctor, actor), version: doctor.version };
  }

  /**
   * Fails early with 412 when If-Match names an older version, before any other check (a stale
   * client should reload, not fix a 409). The repository re-checks atomically while writing.
   */
  private assertPrecondition(existing: DoctorEntity, ifMatch: IfMatch | undefined): void {
    const versions = expectedVersions(ifMatch);
    if (versions !== undefined && !versions.some((version) => version.toUpperCase() === existing.version)) {
      throw AppError.preconditionFailed("The doctor was changed by someone else. Reload it and try again.");
    }
  }

  /** Runs a repository write and turns its typed errors into HTTP-ready AppErrors. */
  private async write<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof DuplicateKeyError) throw this.duplicate(error.field);
      if (error instanceof VersionMismatchError) {
        throw AppError.preconditionFailed("The doctor was changed by someone else. Reload it and try again.");
      }
      throw error;
    }
  }

  private assertDoctorCanSelfEdit(id: string, changes: PatchDoctorDto, actor: AuthenticatedUser): void {
    // Checked BEFORE loading the record, so a 403-vs-404 difference can't reveal
    // which doctor IDs exist. (Simplification: the doctor's user ID equals the doctor ID.)
    if (!actor.roles.includes("doctor") || actor.id.toLowerCase() !== id.toLowerCase()) {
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
    // A friendly early 409 for the common case. It is NOT atomic (check-then-write): the
    // repository's unique rules (UNIQUE constraints in SQL Server) are the real guarantee,
    // and their DuplicateKeyError is mapped to the same 409 by `write`.
    if (email !== undefined) {
      const owner = await this.repository.findByEmail(email);
      if (owner !== undefined && owner.id !== excludeId) throw this.duplicate("email");
    }
    if (licenseNumber !== undefined) {
      const owner = await this.repository.findByLicenseNumber(licenseNumber);
      if (owner !== undefined && owner.id !== excludeId) throw this.duplicate("licenseNumber");
    }
  }

  private duplicate(field: string): AppError {
    return AppError.conflict(DUPLICATE_MESSAGES[field] ?? "A doctor with these details already exists", { field });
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
