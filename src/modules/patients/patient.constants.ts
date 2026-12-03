export const PATIENT_SORT_FIELDS = ["lastName", "firstName", "mrn", "createdAt"] as const;
export type PatientSortField = (typeof PATIENT_SORT_FIELDS)[number];

export const DEFAULT_PATIENT_PAGE_SIZE = 20;
export const MAX_PATIENT_PAGE_SIZE = 100;

/** Caller lookup returns at most this many records (a family can share one phone). */
export const MAX_LOOKUP_RESULTS = 20;

/** Languages the clinic (and later the voice agent) can serve. ISO 639-1 codes. */
export const PREFERRED_LANGUAGES = ["en", "bn", "es"] as const;
export type PreferredLanguage = (typeof PREFERRED_LANGUAGES)[number];

/**
 * PHI fields that are MASKED in every response and can be revealed one at a time through
 * POST /patients/:id/reveal (which writes an audit entry). Names and the MRN stay visible:
 * staff need them to identify the right person (the "minimum necessary" to do the job).
 */
export const MASKED_FIELDS = ["dateOfBirth", "phone", "email"] as const;
export type MaskedField = (typeof MASKED_FIELDS)[number];

/** What is recorded in the PHI access log. Only "reveal" for now. */
export const PHI_ACCESS_ACTIONS = ["reveal"] as const;
export type PhiAccessAction = (typeof PHI_ACCESS_ACTIONS)[number];

/** "MRN-000042": six digits, more when the counter passes 999,999. */
export const MRN_PATTERN = /^MRN-\d{6,}$/;

/** Formats the MRN counter the same way as the SQL Server DEFAULT (FORMAT(n, 'D6')). */
export function formatMrn(sequence: number): string {
  return `MRN-${String(sequence).padStart(6, "0")}`;
}
