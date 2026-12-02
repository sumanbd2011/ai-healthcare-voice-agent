import type { AuthenticatedUser } from "../../interfaces/auth.interface.js";
import type { DoctorEntity } from "./doctor.entity.js";
import type { DoctorResponseDto } from "./doctor.schemas.js";

/**
 * Entity → response DTO. Fields are copied explicitly (no `...entity` spread), so a
 * new internal column added to the entity can never leak by accident.
 * Admins additionally see the license number and internal notes.
 */
export function toDoctorResponse(entity: DoctorEntity, viewer: AuthenticatedUser): DoctorResponseDto {
  const dto: DoctorResponseDto = {
    id: entity.id,
    firstName: entity.firstName,
    lastName: entity.lastName,
    fullName: `Dr. ${entity.firstName} ${entity.lastName}`,
    email: entity.email,
    phone: entity.phone,
    specialization: entity.specialization,
    yearsOfExperience: entity.yearsOfExperience,
    isAcceptingNewPatients: entity.isAcceptingNewPatients,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
  };

  if (viewer.roles.includes("admin")) {
    dto.licenseNumber = entity.licenseNumber;
    dto.internalNotes = entity.internalNotes;
  }
  return dto;
}
