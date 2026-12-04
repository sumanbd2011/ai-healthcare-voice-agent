import type { AuthenticatedUser } from "../../interfaces/auth.interface.js";
import { DuplicateKeyError, VersionMismatchError } from "../../repositories/repository-errors.js";
import type { PaginationMeta } from "../../types/api-response.types.js";
import { AppError } from "../../utils/app-error.js";
import { expectedVersions, type IfMatch } from "../../utils/conditional-request.js";
import { logger } from "../../utils/logger.js";
import { buildPaginationMeta, type PageRequest } from "../../utils/pagination.js";
import { getRequestContext } from "../../utils/request-context.js";
import { MAX_LOOKUP_RESULTS, type MaskedField } from "./patient.constants.js";
import type { PatientEntity } from "./patient.entity.js";
import { toPatientResponse, toPhiAccessEntryResponse } from "./patient.mapper.js";
import type { PatientRepository, PhiAccessLogRepository } from "./patient.repository.js";
import type {
  CreatePatientDto,
  ListPatientsQueryDto,
  PatchPatientDto,
  PatientResponseDto,
  PhiAccessEntryDto,
  RevealResponseDto,
} from "./patient.schemas.js";

export interface VersionedPatient {
  patient: PatientResponseDto;
  version: string;
}

export interface Page<T> {
  items: T[];
  pagination: PaginationMeta;
}

const STALE_MESSAGE = "The patient record was changed by someone else. Reload it and try again.";

/** "Is this doctor treating this patient?" Answered from appointments; injected to keep modules decoupled. */
export type TreatingDoctorCheck = (doctorId: string, patientId: string) => Promise<boolean>;

/** Staff (receptionists) and admins work with any patient record. */
function isPrivileged(actor: AuthenticatedUser): boolean {
  return actor.roles.includes("staff") || actor.roles.includes("admin");
}

/**
 * Patient business rules.
 *
 * Access (the router checks roles first; this class checks WHICH record):
 *   staff, admin   every record
 *   patient        only the record linked to their own login (userId); anything else → 403,
 *                  the same answer whether or not the record exists
 *   doctor         read + reveal only for THEIR patients: at least one booked appointment together
 *                  (`isTreatingDoctor`); anything else → 403, whether or not the record exists
 *
 * PHI: every response is masked; `reveal` returns one real value and FIRST writes an audit entry.
 * If the audit write fails, the value is not returned (fail closed). Logs carry IDs only.
 */
export class PatientService {
  private readonly patients: PatientRepository;
  private readonly accessLog: PhiAccessLogRepository;
  private readonly now: () => Date;
  private readonly isTreatingDoctor: TreatingDoctorCheck;

  constructor(
    patients: PatientRepository,
    accessLog: PhiAccessLogRepository,
    now: () => Date = () => new Date(),
    isTreatingDoctor: TreatingDoctorCheck = async () => false,
  ) {
    this.patients = patients;
    this.accessLog = accessLog;
    this.now = now;
    this.isTreatingDoctor = isTreatingDoctor;
  }

  async list(query: ListPatientsQueryDto): Promise<Page<PatientResponseDto>> {
    const { items, totalRecords } = await this.patients.findPage(query);
    return { items: items.map(toPatientResponse), pagination: buildPaginationMeta(totalRecords, query) };
  }

  /** "Who is calling?": every patient with this phone (families share numbers), masked. */
  async lookupByPhone(phone: string, actor: AuthenticatedUser): Promise<PatientResponseDto[]> {
    const found = await this.patients.findByPhone(phone, MAX_LOOKUP_RESULTS);
    logger.info("Patient lookup by phone", { actorId: actor.id, matches: found.length });
    return found.map(toPatientResponse);
  }

  async getById(id: string, actor: AuthenticatedUser): Promise<VersionedPatient> {
    return this.versioned(await this.readable(id, actor));
  }

  async getMine(actor: AuthenticatedUser): Promise<VersionedPatient> {
    const patient = await this.patients.findByUserId(actor.id);
    if (patient === undefined) throw AppError.notFound("No patient record is linked to this login");
    return this.versioned(patient);
  }

  async create(input: CreatePatientDto, actor: AuthenticatedUser): Promise<VersionedPatient> {
    const timestamp = this.now().toISOString();
    const created = await this.write(() => this.patients.create({ ...input, createdAt: timestamp, updatedAt: timestamp }));
    logger.info("Patient created", { patientId: created.id, actorId: actor.id });
    return this.versioned(created);
  }

  async update(id: string, changes: PatchPatientDto, actor: AuthenticatedUser, ifMatch?: IfMatch): Promise<VersionedPatient> {
    const existing = await this.findOrThrow(id);
    const versions = expectedVersions(ifMatch);
    if (versions !== undefined && !versions.some((version) => version.toUpperCase() === existing.version)) {
      throw AppError.preconditionFailed(STALE_MESSAGE);
    }
    const updated = await this.write(() =>
      this.patients.update(existing.id, { ...changes, updatedAt: this.now().toISOString() }, versions),
    );
    if (updated === undefined) throw this.notFound(id);
    // Field NAMES only, never values.
    logger.info("Patient updated", { patientId: existing.id, actorId: actor.id, fields: Object.keys(changes) });
    return this.versioned(updated);
  }

  async delete(id: string, actor: AuthenticatedUser, ifMatch?: IfMatch): Promise<void> {
    const deleted = await this.write(() => this.patients.delete(id, expectedVersions(ifMatch)));
    if (!deleted) throw this.notFound(id);
    logger.info("Patient deleted", { patientId: id, actorId: actor.id });
  }

  /** Returns ONE real PHI value, after recording who asked for which field. */
  async reveal(id: string, field: MaskedField, actor: AuthenticatedUser): Promise<RevealResponseDto> {
    const patient = await this.readable(id, actor);
    await this.accessLog.record({
      patientId: patient.id,
      field,
      action: "reveal",
      actorId: actor.id,
      actorRoles: [...actor.roles],
      requestId: getRequestContext()?.requestId ?? null,
      accessedAt: this.now().toISOString(),
    });
    logger.info("Patient field revealed", { patientId: patient.id, field, actorId: actor.id });
    return { field, value: patient[field] };
  }

  /** Admin: the audit trail of a record (it outlives the record, so there is no existence check). */
  async accessHistory(id: string, page: PageRequest): Promise<Page<PhiAccessEntryDto>> {
    const { items, totalRecords } = await this.accessLog.findPageForPatient(id, page);
    return { items: items.map(toPhiAccessEntryResponse), pagination: buildPaginationMeta(totalRecords, page) };
  }

  // -------------------------------------------------------------------------

  /** Loads a record the actor may read. Patients and doctors get the same 403 for "not yours" and "missing". */
  private async readable(id: string, actor: AuthenticatedUser): Promise<PatientEntity> {
    const patient = await this.patients.findById(id);
    if (isPrivileged(actor)) {
      if (patient === undefined) throw this.notFound(id);
      return patient;
    }
    if (patient !== undefined) {
      if (actor.roles.includes("patient") && patient.userId !== null && patient.userId === actor.id) return patient;
      if (actor.roles.includes("doctor") && (await this.isTreatingDoctor(actor.id, patient.id))) return patient;
    }
    throw AppError.forbidden(
      actor.roles.includes("doctor")
        ? "Doctors can only access patients they have a booked appointment with"
        : "Patients can only access their own record",
    );
  }

  private versioned(patient: PatientEntity): VersionedPatient {
    return { patient: toPatientResponse(patient), version: patient.version };
  }

  private async write<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof DuplicateKeyError) {
        throw AppError.conflict("Another patient record is already linked to this login", { field: error.field });
      }
      if (error instanceof VersionMismatchError) throw AppError.preconditionFailed(STALE_MESSAGE);
      throw error;
    }
  }

  private async findOrThrow(id: string): Promise<PatientEntity> {
    const patient = await this.patients.findById(id);
    if (patient === undefined) throw this.notFound(id);
    return patient;
  }

  private notFound(id: string): AppError {
    return AppError.notFound(`Patient ${id} not found`);
  }
}
