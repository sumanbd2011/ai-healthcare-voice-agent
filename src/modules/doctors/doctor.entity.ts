import type { Entity } from "../../interfaces/repository.interface.js";
import type { Specialization } from "./doctor.constants.js";

/**
 * ENTITY: how a doctor is STORED. It mirrors the future SQL Server table, including
 * internal columns that must never leak to every API consumer (internalNotes,
 * licenseNumber). Never send an entity directly in an API response; map it to a DTO.
 */
export interface DoctorEntity extends Entity {
  readonly id: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  specialization: Specialization;
  licenseNumber: string;
  yearsOfExperience: number;
  isAcceptingNewPatients: boolean;
  /** Staff-only remarks. Visible to admins, never to patients. */
  internalNotes: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * Opaque concurrency token (16 uppercase hex characters) that changes on every write.
   * SQL Server: the ROWVERSION column. In memory: a process-wide counter. Sent as the ETag.
   */
  readonly version: string;
}
