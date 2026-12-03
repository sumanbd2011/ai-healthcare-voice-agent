import { MASKED_FIELDS } from "./patient.constants.js";
import type { PatientEntity, PhiAccessEntry } from "./patient.entity.js";
import { maskDateOfBirth, maskEmail, maskPhone } from "./patient.masking.js";
import type { PatientResponseDto, PhiAccessEntryDto } from "./patient.schemas.js";

/**
 * Entity → response DTO, with PHI MASKED. This is the only way a patient leaves the API besides
 * the audited reveal. Fields are copied one by one, so a new column can never leak by accident.
 */
export function toPatientResponse(entity: PatientEntity): PatientResponseDto {
  return {
    id: entity.id,
    mrn: entity.mrn,
    firstName: entity.firstName,
    lastName: entity.lastName,
    dateOfBirth: maskDateOfBirth(entity.dateOfBirth),
    phone: maskPhone(entity.phone),
    email: entity.email === null ? null : maskEmail(entity.email),
    preferredLanguage: entity.preferredLanguage,
    userId: entity.userId,
    maskedFields: [...MASKED_FIELDS],
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
  };
}

export function toPhiAccessEntryResponse(entry: PhiAccessEntry): PhiAccessEntryDto {
  return {
    id: entry.id,
    patientId: entry.patientId,
    field: entry.field,
    action: entry.action,
    actorId: entry.actorId,
    actorRoles: [...entry.actorRoles],
    requestId: entry.requestId,
    accessedAt: entry.accessedAt,
  };
}
