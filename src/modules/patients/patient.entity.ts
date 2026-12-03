import type { Role } from "../../interfaces/auth.interface.js";
import type { MaskedField, PhiAccessAction, PreferredLanguage } from "./patient.constants.js";

/**
 * ENTITY: how a patient is STORED (dbo.Patients). Almost every field is PHI: it never goes
 * to the logs (log `patientId`), and leaves the API only through the masking mapper or an
 * audited reveal.
 */
export interface PatientEntity {
  readonly id: string;
  /** Medical record number, "MRN-000001". Assigned by the repository (a SQL SEQUENCE), never changed. */
  readonly mrn: string;
  firstName: string;
  lastName: string;
  /** Calendar date "YYYY-MM-DD" (no time, no timezone). */
  dateOfBirth: string;
  /** E.164. Not unique: family members often share a phone. */
  phone: string;
  email: string | null;
  preferredLanguage: PreferredLanguage;
  /** The login (auth user ID) of the patient themself, if they have one. Unique when set. */
  userId: string | null;
  createdAt: string;
  updatedAt: string;
  /** ROWVERSION token (16 uppercase hex), sent as the ETag. */
  readonly version: string;
}

/** One audited access to a PHI field. Records WHO saw WHICH field WHEN, never the value. */
export interface PhiAccessEntry {
  readonly id: number;
  patientId: string;
  field: MaskedField;
  action: PhiAccessAction;
  actorId: string;
  actorRoles: Role[];
  requestId: string | null;
  accessedAt: string;
}
