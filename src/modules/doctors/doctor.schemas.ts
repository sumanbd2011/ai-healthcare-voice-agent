import { z } from "zod";

import type { RequestSchemas } from "../../middleware/validate-request.middleware.js";
import { paginationQueryShape, searchQuerySchema, SORT_ORDERS, uuidParamsSchema } from "../../utils/common-schemas.js";
import {
  DEFAULT_DOCTOR_PAGE_SIZE,
  DOCTOR_SORT_FIELDS,
  MAX_DOCTOR_PAGE_SIZE,
  SPECIALIZATIONS,
} from "./doctor.constants.js";

/**
 * These Zod schemas are the single source of truth for doctor DTOs:
 *  - they VALIDATE incoming requests (validateRequest middleware),
 *  - their inferred types are the DTO TYPES used by controllers and services,
 *  - they GENERATE the OpenAPI documentation.
 * Change a rule here and validation, types and docs all change together.
 */

const personName = z.string().trim().min(1).max(100);

// Fields shared by create / replace / patch, WITHOUT defaults (PATCH must not apply defaults).
const doctorFields = {
  firstName: personName.describe("Given name").meta({ example: "Ana" }),
  lastName: personName.describe("Family name").meta({ example: "Rivera" }),
  email: z
    .email()
    .max(254)
    .transform((value) => value.toLowerCase())
    .describe("Work email, stored lowercase. Must be unique.")
    .meta({ example: "ana.rivera@clinic.example" }),
  phone: z
    .string()
    .trim()
    .regex(/^\+[1-9]\d{7,14}$/, "phone must be in E.164 format, e.g. +15550100123")
    .describe("E.164 phone number")
    .meta({ example: "+15550100123" }),
  specialization: z.enum(SPECIALIZATIONS).describe("Medical specialization"),
  licenseNumber: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9-]{4,20}$/, "licenseNumber must be 4-20 letters, digits or hyphens")
    .transform((value) => value.toUpperCase())
    .describe("Medical license number. Must be unique. Admin-only in responses.")
    .meta({ example: "MD-48213" }),
  yearsOfExperience: z.int().min(0).max(70).describe("Years in practice").meta({ example: 12 }),
  isAcceptingNewPatients: z.boolean().describe("Whether new patients can book"),
  internalNotes: z.string().trim().max(1000).nullable().describe("Staff-only notes. Admin-only in responses."),
};

/** POST body. `strictObject` rejects unknown fields (protects against mass assignment). */
export const createDoctorBodySchema = z
  .strictObject({
    ...doctorFields,
    isAcceptingNewPatients: doctorFields.isAcceptingNewPatients.default(true),
    internalNotes: doctorFields.internalNotes.default(null),
  })
  .meta({ id: "CreateDoctorRequest" });

/** PUT body: a complete replacement. Omitted optional fields are reset to their defaults. */
export const replaceDoctorBodySchema = createDoctorBodySchema.meta({ id: "ReplaceDoctorRequest" });

/** PATCH body: any subset of fields, but at least one. */
export const patchDoctorBodySchema = z
  .strictObject(doctorFields)
  .partial()
  .refine((value) => Object.keys(value).length > 0, { message: "Provide at least one field to update" })
  .meta({ id: "PatchDoctorRequest" });

export const listDoctorsQuerySchema = z.object({
  ...paginationQueryShape({ defaultPageSize: DEFAULT_DOCTOR_PAGE_SIZE, maxPageSize: MAX_DOCTOR_PAGE_SIZE }),
  search: searchQuerySchema.describe("Matches first name, last name or email (case-insensitive)"),
  specialization: z.enum(SPECIALIZATIONS).optional().describe("Only doctors with this specialization"),
  sortBy: z.enum(DOCTOR_SORT_FIELDS).default("lastName").describe("Field to sort by"),
  sortOrder: z.enum(SORT_ORDERS).default("asc").describe("Sort direction"),
});

/** Response DTO. Defines exactly what clients may see; anything not listed here never leaves the API. */
export const doctorResponseSchema = z
  .object({
    id: z.guid().describe("Lowercase GUID"),
    firstName: z.string(),
    lastName: z.string(),
    fullName: z.string().meta({ example: "Dr. Ana Rivera" }),
    email: z.email(),
    phone: z.string(),
    specialization: z.enum(SPECIALIZATIONS),
    yearsOfExperience: z.int(),
    isAcceptingNewPatients: z.boolean(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    licenseNumber: z.string().optional().describe("Admin only"),
    internalNotes: z.string().nullable().optional().describe("Admin only"),
  })
  .meta({ id: "DoctorResponse" });

// ---------------------------------------------------------------------------
// DTO types, inferred from the schemas (never written twice)
// ---------------------------------------------------------------------------

export type CreateDoctorDto = z.output<typeof createDoctorBodySchema>;
export type ReplaceDoctorDto = z.output<typeof replaceDoctorBodySchema>;
export type PatchDoctorDto = z.output<typeof patchDoctorBodySchema>;
export type ListDoctorsQueryDto = z.output<typeof listDoctorsQuerySchema>;
export type DoctorResponseDto = z.output<typeof doctorResponseSchema>;

// ---------------------------------------------------------------------------
// Per-route request schemas (used by validateRequest and getValidated)
// ---------------------------------------------------------------------------

export const listDoctorsRequest = { query: listDoctorsQuerySchema } satisfies RequestSchemas;
export const doctorIdRequest = { params: uuidParamsSchema } satisfies RequestSchemas;
export const createDoctorRequest = { body: createDoctorBodySchema } satisfies RequestSchemas;
export const replaceDoctorRequest = { params: uuidParamsSchema, body: replaceDoctorBodySchema } satisfies RequestSchemas;
export const patchDoctorRequest = { params: uuidParamsSchema, body: patchDoctorBodySchema } satisfies RequestSchemas;
