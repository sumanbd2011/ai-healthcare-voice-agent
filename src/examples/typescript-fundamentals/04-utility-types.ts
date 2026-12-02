/**
 * Topic: built-in utility types that transform one type into another.
 */

interface PatientRecord {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  phone?: string;
  notes?: string;
}

// Partial<T>: every property optional — ideal for PATCH/update payloads.
type PatientUpdate = Partial<Omit<PatientRecord, "id">>;

// Required<T>: every property mandatory.
type CompletePatient = Required<PatientRecord>;

// Pick<T, K>: keep only some properties — e.g. a safe public summary.
type PatientSummary = Pick<PatientRecord, "id" | "firstName" | "lastName">;

// Omit<T, K>: remove properties — e.g. the create payload has no id yet.
type NewPatient = Omit<PatientRecord, "id">;

// Readonly<T>: nothing can be reassigned.
type FrozenPatient = Readonly<PatientRecord>;

// Record<K, V>: an object with known keys and one value type.
type AppointmentCountByDay = Record<"mon" | "tue" | "wed" | "thu" | "fri", number>;

// ReturnType / Awaited / Parameters: derive types from existing functions.
async function fetchPatientSummary(id: string): Promise<PatientSummary> {
  return { id, firstName: "Alex", lastName: "Sample" };
}
type FetchResult = Awaited<ReturnType<typeof fetchPatientSummary>>; // PatientSummary
type FetchArgs = Parameters<typeof fetchPatientSummary>; // [id: string]

function toSummary(patient: PatientRecord): PatientSummary {
  return { id: patient.id, firstName: patient.firstName, lastName: patient.lastName };
}

export async function runUtilityTypesExample(): Promise<void> {
  const draft: NewPatient = { firstName: "Alex", lastName: "Sample", email: "alex@example.com" };
  const update: PatientUpdate = { phone: "+1-555-0101" };
  const patient: FrozenPatient = { id: "demo-1", ...draft, ...update };
  // patient.email = "x"; // Error: read-only

  const complete: CompletePatient = { ...patient, phone: patient.phone ?? "", notes: "" };
  const weekly: AppointmentCountByDay = { mon: 4, tue: 2, wed: 0, thu: 5, fri: 3 };

  const args: FetchArgs = ["demo-1"];
  const fetched: FetchResult = await fetchPatientSummary(...args);

  console.log("Summary:", toSummary(complete));
  console.log("Fetched:", fetched);
  console.log("Total weekly appointments:", Object.values(weekly).reduce((a, b) => a + b, 0));
}
