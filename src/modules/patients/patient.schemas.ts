import { z } from "zod";

import { ROLES } from "../../interfaces/auth.interface.js";
import type { RequestSchemas } from "../../middleware/validate-request.middleware.js";
import { paginationQueryShape, searchQuerySchema, SORT_ORDERS, uuidParamsSchema } from "../../utils/common-schemas.js";
import {
  DEFAULT_PATIENT_PAGE_SIZE,
  MASKED_FIELDS,
  MAX_PATIENT_PAGE_SIZE,
  PATIENT_SORT_FIELDS,
  PHI_ACCESS_ACTIONS,
  PREFERRED_LANGUAGES,
} from "./patient.constants.js";

/** Single source of truth for patient DTOs: validation, DTO types and the OpenAPI document. */

const personName = z.string().trim().min(1).max(100);
const E164 = /^\+[1-9]\d{7,14}$/;
const e164Phone = z.string().trim().regex(E164, "phone must be in E.164 format, e.g. +15550100123");
const EARLIEST_BIRTH_DATE = "1900-01-01";

const patientFields = {
  firstName: personName.describe("Given name").meta({ example: "Rahim" }),
  lastName: personName.describe("Family name").meta({ example: "Uddin" }),
  dateOfBirth: z.iso
    .date()
    .refine((value) => value >= EARLIEST_BIRTH_DATE, { message: `dateOfBirth must be on or after ${EARLIEST_BIRTH_DATE}` })
    // ISO dates compare correctly as text. "Today" in UTC: a birth later today elsewhere is still not in the future by more than a day.
    .refine((value) => value <= new Date().toISOString().slice(0, 10), { message: "dateOfBirth cannot be in the future" })
    .describe("Calendar date YYYY-MM-DD. PHI.")
    .meta({ example: "1985-04-12" }),
  phone: e164Phone.describe("E.164 phone number. PHI. Not unique (families share phones).").meta({ example: "+8801711000111" }),
  email: z
    .email()
    .max(254)
    .transform((value) => value.toLowerCase())
    .nullable()
    .describe("Optional email, stored lowercase. PHI."),
  preferredLanguage: z.enum(PREFERRED_LANGUAGES).describe("Language for calls and messages (ISO 639-1)"),
  userId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/, "userId must be 1-64 letters, digits, _ or -")
    .nullable()
    .describe("The patient's own login (auth user ID), if any. Lets the patient read their record. Unique."),
};

/** POST body. `strictObject`: unknown fields (e.g. `mrn`, `id`) are rejected, not ignored. */
export const createPatientBodySchema = z
  .strictObject({
    ...patientFields,
    email: patientFields.email.default(null),
    preferredLanguage: patientFields.preferredLanguage.default("en"),
    userId: patientFields.userId.default(null),
  })
  .meta({ id: "CreatePatientRequest" });

/** PATCH body: any subset of fields, at least one. The MRN can never be changed. */
export const patchPatientBodySchema = z
  .strictObject(patientFields)
  .partial()
  .refine((value) => Object.keys(value).length > 0, { message: "Provide at least one field to update" })
  .meta({ id: "PatchPatientRequest" });

export const listPatientsQuerySchema = z.object({
  ...paginationQueryShape({ defaultPageSize: DEFAULT_PATIENT_PAGE_SIZE, maxPageSize: MAX_PATIENT_PAGE_SIZE }),
  search: searchQuerySchema.describe(
    "`MRN-000042` → that MRN (exact); `+15550100123` → that phone (exact); anything else → first or last name contains (case-insensitive)",
  ),
  sortBy: z.enum(PATIENT_SORT_FIELDS).default("lastName").describe("Field to sort by"),
  sortOrder: z.enum(SORT_ORDERS).default("asc").describe("Sort direction"),
});

export const lookupPatientsQuerySchema = z.object({
  phone: e164Phone.describe("The caller's number in E.164, e.g. from caller ID"),
});

export const revealBodySchema = z
  .strictObject({ field: z.enum(MASKED_FIELDS).describe("The one field to reveal") })
  .meta({ id: "RevealPatientFieldRequest" });

export const accessLogQuerySchema = z.object({
  ...paginationQueryShape({ defaultPageSize: DEFAULT_PATIENT_PAGE_SIZE, maxPageSize: MAX_PATIENT_PAGE_SIZE }),
});

/**
 * Response DTO. `dateOfBirth`, `phone` and `email` hold MASKED display values (listed in
 * `maskedFields`); the real value needs POST /patients/:id/reveal.
 */
export const patientResponseSchema = z
  .object({
    id: z.guid().describe("Lowercase GUID"),
    mrn: z.string().meta({ example: "MRN-000042" }),
    firstName: z.string(),
    lastName: z.string(),
    dateOfBirth: z.string().describe("MASKED, e.g. 1985-**-**").meta({ example: "1985-**-**" }),
    phone: z.string().describe("MASKED, e.g. +*******0123").meta({ example: "+*********0111" }),
    email: z.string().nullable().describe("MASKED, e.g. r***@example.com"),
    preferredLanguage: z.enum(PREFERRED_LANGUAGES),
    userId: z.string().nullable(),
    maskedFields: z.array(z.enum(MASKED_FIELDS)).describe("Fields that hold masked values"),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .meta({ id: "PatientResponse" });

export const revealResponseSchema = z
  .object({
    field: z.enum(MASKED_FIELDS),
    value: z.string().nullable().describe("The real value (null if the patient has none). Do not store or log it."),
  })
  .meta({ id: "PatientFieldRevealResponse" });

export const phiAccessEntryResponseSchema = z
  .object({
    id: z.int(),
    patientId: z.guid(),
    field: z.enum(MASKED_FIELDS),
    action: z.enum(PHI_ACCESS_ACTIONS),
    actorId: z.string(),
    actorRoles: z.array(z.enum(ROLES)),
    requestId: z.string().nullable(),
    accessedAt: z.iso.datetime(),
  })
  .meta({ id: "PhiAccessEntry" });

export type CreatePatientDto = z.output<typeof createPatientBodySchema>;
export type PatchPatientDto = z.output<typeof patchPatientBodySchema>;
export type ListPatientsQueryDto = z.output<typeof listPatientsQuerySchema>;
export type PatientResponseDto = z.output<typeof patientResponseSchema>;
export type RevealResponseDto = z.output<typeof revealResponseSchema>;
export type PhiAccessEntryDto = z.output<typeof phiAccessEntryResponseSchema>;

export const listPatientsRequest = { query: listPatientsQuerySchema } satisfies RequestSchemas;
export const lookupPatientsRequest = { query: lookupPatientsQuerySchema } satisfies RequestSchemas;
export const patientIdRequest = { params: uuidParamsSchema } satisfies RequestSchemas;
export const createPatientRequest = { body: createPatientBodySchema } satisfies RequestSchemas;
export const patchPatientRequest = { params: uuidParamsSchema, body: patchPatientBodySchema } satisfies RequestSchemas;
export const revealRequest = { params: uuidParamsSchema, body: revealBodySchema } satisfies RequestSchemas;
export const accessLogRequest = { params: uuidParamsSchema, query: accessLogQuerySchema } satisfies RequestSchemas;
