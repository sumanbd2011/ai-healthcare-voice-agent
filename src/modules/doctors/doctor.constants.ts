export const SPECIALIZATIONS = [
  "cardiology",
  "dermatology",
  "family-medicine",
  "general-practice",
  "neurology",
  "orthopedics",
  "pediatrics",
  "psychiatry",
] as const;

export type Specialization = (typeof SPECIALIZATIONS)[number];

export const DOCTOR_SORT_FIELDS = ["lastName", "firstName", "specialization", "yearsOfExperience", "createdAt"] as const;

export type DoctorSortField = (typeof DOCTOR_SORT_FIELDS)[number];

export const DEFAULT_DOCTOR_PAGE_SIZE = 20;

/** Hard cap: protects the server (and later the database) from "give me 1,000,000 rows". */
export const MAX_DOCTOR_PAGE_SIZE = 100;

/** Fields a doctor may change on their own profile. Everything else is admin-only. */
export const DOCTOR_SELF_EDITABLE_FIELDS = ["phone", "isAcceptingNewPatients"] as const;
