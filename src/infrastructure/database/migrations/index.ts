import type { Migration } from "kysely/migration";

import * as createDoctors from "./2026_12_03_001_create_doctors.js";
import * as createChat from "./2026_12_03_002_create_chat.js";
import * as createTicketsAndIdempotency from "./2026_12_03_003_create_tickets_and_idempotency.js";
import * as createPatients from "./2026_12_03_004_create_patients.js";
import * as createDoctorAvailability from "./2026_12_03_005_create_doctor_availability.js";
import * as createAppointments from "./2026_12_03_006_create_appointments.js";
import * as createCalls from "./2026_12_07_007_create_calls.js";
import * as createCallTranscripts from "./2026_12_08_008_create_call_transcripts.js";
import * as addAgentToCalls from "./2026_12_10_009_add_agent_to_calls.js";

/**
 * Every migration, by name. Kysely runs them in alphabetical order of the name, which is
 * why names start with a date and a sequence number (yyyy_mm_dd_nnn_description).
 *
 * The list is explicit (not a folder scan) so that it is type-checked, survives the build
 * into dist/ unchanged, and works the same on Windows and Linux. Add new migrations at
 * the end; never rename or remove one that has run anywhere.
 */
export const migrations: Readonly<Record<string, Migration>> = Object.freeze({
  "2026_12_03_001_create_doctors": createDoctors,
  "2026_12_03_002_create_chat": createChat,
  "2026_12_03_003_create_tickets_and_idempotency": createTicketsAndIdempotency,
  "2026_12_03_004_create_patients": createPatients,
  "2026_12_03_005_create_doctor_availability": createDoctorAvailability,
  "2026_12_03_006_create_appointments": createAppointments,
  "2026_12_07_007_create_calls": createCalls,
  "2026_12_08_008_create_call_transcripts": createCallTranscripts,
  "2026_12_10_009_add_agent_to_calls": addAgentToCalls,
});
