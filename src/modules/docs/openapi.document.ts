import { z } from "zod";

import { API_PREFIX, AUTH_MODES, BROWSER_CALL_TOKEN_TTL_SECONDS, REALTIME_PATH } from "../../constants/app.js";
import { ERROR_CODES } from "../../constants/error-codes.js";
import type { AppConfig } from "../../interfaces/app-config.interface.js";
import { ROLES } from "../../interfaces/auth.interface.js";
import { REQUEST_ID_HEADER } from "../../middleware/request-context.middleware.js";
import { DEV_USER_ID_HEADER, DEV_USER_ROLES_HEADER } from "../../services/auth/auth-providers.js";
import { uuidParamsSchema } from "../../utils/common-schemas.js";
import { MAX_HISTORY_LIMIT, MAX_ROOMS_PAGE_SIZE } from "../chat/chat.constants.js";
import {
  addMembersBodySchema,
  chatHistoryResponseSchema,
  chatMessageResponseSchema,
  chatRoomResponseSchema,
  createRoomBodySchema,
  historyQuerySchema,
  listRoomsQuerySchema,
} from "../chat/chat.schemas.js";
import {
  appointmentResponseSchema,
  bookAppointmentBodySchema,
  listAppointmentsQuerySchema,
  MAX_APPOINTMENT_PAGE_SIZE,
  rescheduleBodySchema,
  slotResponseSchema,
  slotsQuerySchema,
  slotsResponseSchema,
} from "../appointments/appointment.schemas.js";
import {
  availabilityIntervalsResponseSchema,
  clinicSettingsResponseSchema,
  createTimeOffBodySchema,
  doctorScheduleResponseSchema,
  intervalsQuerySchema,
  putScheduleBodySchema,
  timeOffParamsSchema,
  timeOffResponseSchema,
  weeklyHoursSchema,
  workingIntervalResponseSchema,
} from "../availability/availability.schemas.js";
import {
  dashboardQuerySchema,
  dashboardSummaryResponseSchema,
  MAX_NEXT_APPOINTMENTS,
  meResponseSchema,
  workingDoctorSchema,
} from "../dashboard/dashboard.schemas.js";
import { MAX_DOCTOR_PAGE_SIZE } from "../doctors/doctor.constants.js";
import {
  createDoctorBodySchema,
  doctorResponseSchema,
  listDoctorsQuerySchema,
  patchDoctorBodySchema,
  replaceDoctorBodySchema,
} from "../doctors/doctor.schemas.js";
import { MAX_LOOKUP_RESULTS, MAX_PATIENT_PAGE_SIZE } from "../patients/patient.constants.js";
import {
  accessLogQuerySchema,
  createPatientBodySchema,
  listPatientsQuerySchema,
  lookupPatientsQuerySchema,
  patchPatientBodySchema,
  patientResponseSchema,
  phiAccessEntryResponseSchema,
  revealBodySchema,
  revealResponseSchema,
} from "../patients/patient.schemas.js";
import { callResponseSchema, listCallsQuerySchema, MAX_CALL_PAGE_SIZE } from "../telephony/call.schemas.js";
import { agentTurnSchema } from "../telephony/transcripts/agent-turn.js";
import {
  MAX_TRANSCRIPT_LIMIT,
  transcriptInterimSchema,
  transcriptQuerySchema,
  transcriptResponseSchema,
  transcriptSegmentResponseSchema,
} from "../telephony/transcripts/transcript.schemas.js";
import { TWILIO_SIGNATURE_HEADER } from "../telephony/twilio-signature.verifier.js";
import { twilioStatusParamsSchema, twilioVoiceParamsSchema } from "../telephony/twilio.schemas.js";
import { SIGNATURE_HEADER, TIMESTAMP_HEADER } from "../webhooks/hmac-signature.verifier.js";
import { internalWebhookEventSchema, webhookRequest, webhookResultSchema } from "../webhooks/webhook.schemas.js";
import { appInfoSchema, healthStatusSchema, livenessStatusSchema, readinessStatusSchema } from "./system.schemas.js";

type JsonSchema = Record<string, unknown>;

/**
 * The OpenAPI document is GENERATED from the same Zod schemas that validate requests,
 * so documentation cannot drift from behaviour.
 */
const componentSchemas = [
  createDoctorBodySchema,
  replaceDoctorBodySchema,
  patchDoctorBodySchema,
  doctorResponseSchema,
  internalWebhookEventSchema,
  webhookResultSchema,
  createRoomBodySchema,
  addMembersBodySchema,
  chatRoomResponseSchema,
  chatMessageResponseSchema,
  chatHistoryResponseSchema,
  createPatientBodySchema,
  patchPatientBodySchema,
  patientResponseSchema,
  revealBodySchema,
  revealResponseSchema,
  phiAccessEntryResponseSchema,
  weeklyHoursSchema,
  putScheduleBodySchema,
  doctorScheduleResponseSchema,
  createTimeOffBodySchema,
  timeOffResponseSchema,
  workingIntervalResponseSchema,
  availabilityIntervalsResponseSchema,
  clinicSettingsResponseSchema,
  bookAppointmentBodySchema,
  rescheduleBodySchema,
  appointmentResponseSchema,
  slotResponseSchema,
  slotsResponseSchema,
  meResponseSchema,
  workingDoctorSchema,
  dashboardSummaryResponseSchema,
  healthStatusSchema,
  appInfoSchema,
  livenessStatusSchema,
  readinessStatusSchema,
  callResponseSchema,
  agentTurnSchema,
  transcriptSegmentResponseSchema,
  transcriptResponseSchema,
  transcriptInterimSchema,
] as const;

// "input" = what clients SEND (fields with defaults become optional).
// Response schemas have no transforms/defaults, so "input" describes them correctly too.
function toJsonSchema(schema: z.ZodType): JsonSchema {
  const { $schema: _ignored, ...jsonSchema } = z.toJSONSchema(schema, { io: "input" }) as JsonSchema;
  return jsonSchema;
}

/** Converts every schema that has a `meta({ id })` into an OpenAPI component, cross-linked by $ref. */
function buildComponentSchemas(): Record<string, JsonSchema> {
  const registry = z.registry<{ id: string }>();
  for (const schema of componentSchemas) {
    const id = schema.meta()?.id;
    if (typeof id === "string") registry.add(schema, { id });
  }
  const { schemas } = z.toJSONSchema(registry, { io: "input", uri: (id) => `#/components/schemas/${id}` });
  return Object.fromEntries(
    Object.entries(schemas).map(([id, schema]) => {
      const { $schema: _ignored, $id: _id, ...rest } = schema as JsonSchema;
      return [id, rest];
    }),
  );
}

function ref(schema: z.ZodType): JsonSchema {
  const id = schema.meta()?.id;
  if (id === undefined) throw new Error("OpenAPI component schemas need a meta id");
  return { $ref: `#/components/schemas/${id}` };
}

/** Turns a z.object used for query/route params into OpenAPI parameter objects. */
function parametersFrom(schema: z.ZodObject, location: "query" | "path"): JsonSchema[] {
  return Object.entries(schema.shape).map(([name, field]) => {
    const { description, ...fieldSchema } = toJsonSchema(field as z.ZodType);
    return {
      name,
      in: location,
      required: location === "path" || !(field as z.ZodType).safeParse(undefined).success,
      ...(typeof description === "string" ? { description } : {}),
      schema: fieldSchema,
    };
  });
}

const errorResponseSchema: JsonSchema = {
  type: "object",
  required: ["success", "message", "error", "timestamp"],
  properties: {
    success: { const: false },
    message: { type: "string" },
    error: {
      type: "object",
      required: ["code"],
      properties: {
        code: { type: "string", enum: Object.values(ERROR_CODES) },
        details: { type: "object", additionalProperties: true },
        requestId: { type: "string", description: `Same value as the ${REQUEST_ID_HEADER} response header` },
      },
    },
    timestamp: { type: "string", format: "date-time" },
  },
};

const validationErrorResponseSchema: JsonSchema = {
  allOf: [
    { $ref: "#/components/schemas/ErrorResponse" },
    {
      type: "object",
      properties: {
        error: {
          type: "object",
          properties: {
            code: { const: ERROR_CODES.VALIDATION_ERROR },
            details: {
              type: "object",
              properties: {
                issues: {
                  type: "array",
                  items: {
                    type: "object",
                    required: ["location", "field", "message", "code"],
                    properties: {
                      location: { type: "string", enum: ["params", "query", "body"] },
                      field: { type: "string", example: "email" },
                      message: { type: "string", example: "Invalid email address" },
                      code: { type: "string", example: "invalid_format" },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  ],
};

const paginationSchema: JsonSchema = {
  type: "object",
  required: ["currentPage", "pageSize", "totalRecords", "totalPages", "hasNextPage", "hasPreviousPage"],
  properties: {
    currentPage: { type: "integer", example: 1 },
    pageSize: { type: "integer", example: 20 },
    totalRecords: { type: "integer", example: 42 },
    totalPages: { type: "integer", example: 3 },
    hasNextPage: { type: "boolean" },
    hasPreviousPage: { type: "boolean" },
  },
};

function successEnvelope(data: JsonSchema, extra: Record<string, JsonSchema> = {}): JsonSchema {
  return {
    type: "object",
    required: ["success", "message", "data", "timestamp", ...Object.keys(extra)],
    properties: {
      success: { const: true },
      message: { type: "string" },
      data,
      ...extra,
      timestamp: { type: "string", format: "date-time" },
    },
  };
}

const json = (schema: JsonSchema) => ({ "application/json": { schema } });
const errorRef = (name: string) => ({ $ref: `#/components/responses/${name}` });

const doctorSecurity = [{ devUserId: [], devUserRoles: [] }];
const idParameters = parametersFrom(uuidParamsSchema, "path");
const singleDoctorResponse = (description: string) => ({
  description,
  headers: { ETag: { $ref: "#/components/headers/ETag" } },
  content: json(successEnvelope(ref(doctorResponseSchema))),
});
const ifMatchParameter = { $ref: "#/components/parameters/IfMatch" };
const twilioSignatureParameter = {
  name: TWILIO_SIGNATURE_HEADER,
  in: "header",
  required: true,
  schema: { type: "string", example: "L/OH5YylLD5NRKLltdqwSvS0BnU=" },
};
const ifNoneMatchParameter = { $ref: "#/components/parameters/IfNoneMatch" };
const singlePatientResponse = (description: string) => ({
  description,
  headers: { ETag: { $ref: "#/components/headers/ETag" } },
  content: json(successEnvelope(ref(patientResponseSchema))),
});
const singleAppointmentResponse = (description: string) => ({
  description,
  headers: { ETag: { $ref: "#/components/headers/ETag" } },
  content: json(successEnvelope(ref(appointmentResponseSchema))),
});
const paginatedOf = (schema: z.ZodType, description: string) => ({
  description,
  content: json(successEnvelope({ type: "array", items: ref(schema) }, { pagination: { $ref: "#/components/schemas/Pagination" } })),
});

export function buildOpenApiDocument(appConfig: AppConfig): JsonSchema {
  const schemas: Record<string, JsonSchema> = {
    ErrorResponse: errorResponseSchema,
    ValidationErrorResponse: validationErrorResponseSchema,
    Pagination: paginationSchema,
    ...buildComponentSchemas(),
  };

  return {
    openapi: "3.1.0",
    info: {
      title: `${appConfig.appName} API`,
      version: "1.0.0",
      description: [
        "Development documentation. **Not served in production.**",
        "",
        `Authentication is a development-only mock (AUTH_MODE: ${AUTH_MODES.join(" | ")}; current: \`${appConfig.auth.mode}\`).`,
        `Send \`${DEV_USER_ID_HEADER}\` and \`${DEV_USER_ROLES_HEADER}\` (comma-separated: ${ROLES.join(", ")}).`,
        "A JWT bearer scheme will replace these headers later.",
        "",
        `**WebSocket** (OpenAPI cannot model it): \`ws://<host>${REALTIME_PATH}\`.`,
        "Authenticate with the same headers on the upgrade request, or (browsers) with `?ticket=` from `POST /realtime/tickets`.",
        "A browser Origin must be an allowed CORS origin or this server itself.",
        "Messages are JSON `{ type, id?, payload }`.",
        "Client → server: `ping`, `echo`, `subscribe`, `unsubscribe`, `audio.simulated`, `chat.join`, `chat.leave`, `chat.send`, `chat.typing`.",
        "Server → client: `welcome`, `pong`, `echo`, `subscribed`, `unsubscribed`, `channel.message`, `audio.ack`, `chat.joined`, `chat.left`, `chat.message`, `chat.ack`, `chat.typing`, `presence.update`, `error`.",
        "Live connections (dev only): `GET /api/v1/diagnostics/realtime`. Protocol: docs/week-01-day-05.md and docs/week-01-day-06.md.",
      ].join("\n"),
    },
    servers: [{ url: API_PREFIX }],
    tags: [
      { name: "System", description: "Health probes and build information. No authentication." },
      { name: "Account", description: "The signed-in user and the dashboard views" },
      { name: "Doctors", description: "Doctor directory. Writes support optimistic concurrency (ETag / If-Match)." },
      {
        name: "Patients",
        description:
          "Patient records (PHI). dateOfBirth, phone and email are MASKED in every response; reveal one field at a time " +
          "with POST /patients/{id}/reveal, which is audited. Responses are Cache-Control: no-store.",
      },
      {
        name: "Availability",
        description:
          "Clinic time zone, doctor weekly hours (local wall-clock time in CLINIC_TIMEZONE) and time-off (UTC ranges). " +
          "Instants are returned in UTC and as local time with the offset of that moment, so DST changes are explicit.",
      },
      {
        name: "Appointments",
        description:
          "Booking on a fixed slot grid. Double booking is impossible (per-doctor lock + a filtered unique index). " +
          "POST needs an Idempotency-Key; rescheduling needs If-Match. Responses are Cache-Control: no-store.",
      },
      { name: "Webhooks", description: "Signed machine-to-machine callbacks" },
      {
        name: "Calls",
        description:
          "Phone calls, for staff and admins: live calls (?state=active) and history. Caller numbers are PHI and only ever " +
          "returned masked (last 4 digits). Responses are Cache-Control: no-store. Live changes: WebSocket channel `calls.live`; " +
          "a call's live transcript: `calls.transcript.<callId>`.",
      },
      {
        name: "Telephony",
        description:
          "Twilio voice webhooks (form-urlencoded, signed with X-Twilio-Signature over PUBLIC_BASE_URL + path). " +
          "Mounted only when Twilio is configured. Caller numbers are PHI: never logged in full.",
      },
      { name: "Chat", description: "Rooms and message history (live messages use the WebSocket)" },
      { name: "Realtime", description: "WebSocket authentication for browsers" },
    ],
    paths: {
      "/health": {
        get: {
          tags: ["System"],
          summary: "Simple health check (kept for existing clients)",
          description: "Does not check dependencies: use /health/ready for that. Not rate limited.",
          responses: { 200: { description: "Healthy", content: json(successEnvelope(ref(healthStatusSchema))) } },
        },
      },
      "/health/live": {
        get: {
          tags: ["System"],
          summary: "Liveness probe",
          description: "Never touches a dependency: a failure means RESTART the process. Not rate limited.",
          responses: { 200: { description: "The process is alive", content: json(successEnvelope(ref(livenessStatusSchema))) } },
        },
      },
      "/health/ready": {
        get: {
          tags: ["System"],
          summary: "Readiness probe",
          description:
            "Runs every dependency check (2 s timeout each). 503 = stop sending traffic here for now; " +
            "`error.details.checks` has the per-dependency status (reason codes only outside production). Not rate limited.",
          responses: {
            200: { description: "Every dependency is up", content: json(successEnvelope(ref(readinessStatusSchema))) },
            503: errorRef("ServiceUnavailable"),
          },
        },
      },
      "/info": {
        get: {
          tags: ["System"],
          summary: "Application and runtime information",
          responses: { 200: { description: "Application information", content: json(successEnvelope(ref(appInfoSchema))) } },
        },
      },
      "/me": {
        get: {
          tags: ["Account"],
          summary: "The signed-in user",
          description:
            "Any signed-in role. Returns the roles, the clinic time zone (show every date in it, with its label), " +
            "and the linked patient or doctor record so a client knows which screens to offer. Cache-Control: no-store.",
          security: doctorSecurity,
          responses: {
            200: { description: "The current user", content: json(successEnvelope(ref(meResponseSchema))) },
            401: errorRef("Unauthorized"),
          },
        },
      },
      "/dashboard/summary": {
        get: {
          tags: ["Account"],
          summary: "One clinic day at a glance",
          description:
            "Staff and admin: the whole clinic. Doctors: only their own appointments and hours. Patients → 403. " +
            "The day is the LOCAL date in the clinic's zone (midnight to midnight, 23 or 25 h on DST days). " +
            `Counts, up to ${MAX_NEXT_APPOINTMENTS} upcoming bookings, and the doctors working that day. Cache-Control: no-store.`,
          security: doctorSecurity,
          parameters: parametersFrom(dashboardQuerySchema, "query"),
          responses: {
            200: { description: "The summary", content: json(successEnvelope(ref(dashboardSummaryResponseSchema))) },
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            422: errorRef("ValidationError"),
          },
        },
      },
      "/doctors": {
        get: {
          tags: ["Doctors"],
          summary: "List doctors (paginated, searchable, filterable, sortable)",
          description: `Any authenticated role. pageSize is capped at ${MAX_DOCTOR_PAGE_SIZE}.`,
          security: doctorSecurity,
          parameters: parametersFrom(listDoctorsQuerySchema, "query"),
          responses: {
            200: {
              description: "One page of doctors",
              content: json(
                successEnvelope({ type: "array", items: ref(doctorResponseSchema) }, { pagination: { $ref: "#/components/schemas/Pagination" } }),
              ),
            },
            401: errorRef("Unauthorized"),
            422: errorRef("ValidationError"),
            429: errorRef("TooManyRequests"),
          },
        },
        post: {
          tags: ["Doctors"],
          summary: "Create a doctor",
          description: "Admin only. Returns 201 with a Location header.",
          security: doctorSecurity,
          requestBody: { required: true, content: json(ref(createDoctorBodySchema)) },
          responses: {
            201: singleDoctorResponse("Created"),
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            409: errorRef("Conflict"),
            415: errorRef("UnsupportedMediaType"),
            422: errorRef("ValidationError"),
          },
        },
      },
      "/doctors/{id}": {
        parameters: idParameters,
        get: {
          tags: ["Doctors"],
          summary: "Get a doctor by ID",
          security: doctorSecurity,
          responses: {
            200: singleDoctorResponse("The doctor"),
            401: errorRef("Unauthorized"),
            404: errorRef("NotFound"),
            422: errorRef("ValidationError"),
          },
        },
        put: {
          tags: ["Doctors"],
          summary: "Replace a doctor",
          description: "Admin only. Full replacement: omitted optional fields are reset to defaults. Send If-Match to avoid overwriting someone else's change.",
          security: doctorSecurity,
          parameters: [ifMatchParameter],
          requestBody: { required: true, content: json(ref(replaceDoctorBodySchema)) },
          responses: {
            200: singleDoctorResponse("Replaced"),
            400: errorRef("BadRequest"),
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            404: errorRef("NotFound"),
            409: errorRef("Conflict"),
            412: errorRef("PreconditionFailed"),
            415: errorRef("UnsupportedMediaType"),
            422: errorRef("ValidationError"),
          },
        },
        patch: {
          tags: ["Doctors"],
          summary: "Partially update a doctor",
          description: "Admin: any field. Doctor: only their own profile, only `phone` and `isAcceptingNewPatients`. Send If-Match to avoid overwriting someone else's change.",
          security: doctorSecurity,
          parameters: [ifMatchParameter],
          requestBody: { required: true, content: json(ref(patchDoctorBodySchema)) },
          responses: {
            200: singleDoctorResponse("Updated"),
            400: errorRef("BadRequest"),
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            404: errorRef("NotFound"),
            409: errorRef("Conflict"),
            412: errorRef("PreconditionFailed"),
            415: errorRef("UnsupportedMediaType"),
            422: errorRef("ValidationError"),
          },
        },
        delete: {
          tags: ["Doctors"],
          summary: "Delete a doctor",
          description: "Admin only. Send If-Match to delete only the version you have seen.",
          security: doctorSecurity,
          parameters: [ifMatchParameter],
          responses: {
            204: { description: "Deleted (no body)" },
            400: errorRef("BadRequest"),
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            404: errorRef("NotFound"),
            412: errorRef("PreconditionFailed"),
          },
        },
      },
      "/settings/clinic": {
        get: {
          tags: ["Availability"],
          summary: "The clinic's time zone and current local time",
          description: "Any signed-in role. `today` is the clinic's date, which can differ from the UTC date around midnight.",
          security: doctorSecurity,
          responses: {
            200: { description: "Clinic settings", content: json(successEnvelope(ref(clinicSettingsResponseSchema))) },
            401: errorRef("Unauthorized"),
          },
        },
      },
      "/doctors/{id}/availability": {
        parameters: idParameters,
        get: {
          tags: ["Availability"],
          summary: "A doctor's weekly schedule",
          description: "Any signed-in role. Before the first save: defaults (15-minute slots, no hours), version null and no ETag.",
          security: doctorSecurity,
          responses: {
            200: {
              description: "The schedule",
              headers: { ETag: { $ref: "#/components/headers/ETag" } },
              content: json(successEnvelope(ref(doctorScheduleResponseSchema))),
            },
            401: errorRef("Unauthorized"),
            404: errorRef("NotFound"),
            422: errorRef("ValidationError"),
          },
        },
        put: {
          tags: ["Availability"],
          summary: "Replace a doctor's weekly schedule",
          description:
            "Staff, admin, or the doctor themself. Hours are LOCAL times in the clinic's zone; the same local time is kept across DST. " +
            "Send If-Match with the ETag to avoid overwriting someone else's change (\"*\" = only if a schedule exists). " +
            "For the FIRST schedule (`version` is null) send If-None-Match: * instead: if someone saved one meanwhile, the answer is 412 and nothing is overwritten. " +
            "Sending both headers is a 400.",
          security: doctorSecurity,
          parameters: [ifMatchParameter, ifNoneMatchParameter],
          requestBody: { required: true, content: json(ref(putScheduleBodySchema)) },
          responses: {
            200: {
              description: "Saved",
              headers: { ETag: { $ref: "#/components/headers/ETag" } },
              content: json(successEnvelope(ref(doctorScheduleResponseSchema))),
            },
            400: errorRef("BadRequest"),
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            404: errorRef("NotFound"),
            412: errorRef("PreconditionFailed"),
            415: errorRef("UnsupportedMediaType"),
            422: errorRef("ValidationError"),
          },
        },
      },
      "/doctors/{id}/availability/intervals": {
        parameters: idParameters,
        get: {
          tags: ["Availability"],
          summary: "Concrete working intervals for a range of local days",
          description:
            "Any signed-in role. Weekly hours expanded per local date (DST-aware) minus time-off. " +
            "Time-off reasons are shown only to staff, admins and the doctor.",
          security: doctorSecurity,
          parameters: parametersFrom(intervalsQuerySchema, "query"),
          responses: {
            200: { description: "Working intervals and time-off", content: json(successEnvelope(ref(availabilityIntervalsResponseSchema))) },
            401: errorRef("Unauthorized"),
            404: errorRef("NotFound"),
            422: errorRef("ValidationError"),
          },
        },
      },
      "/doctors/{id}/time-off": {
        parameters: idParameters,
        post: {
          tags: ["Availability"],
          summary: "Add time-off",
          description:
            "Staff, admin, or the doctor themself. Times need an offset or Z and are stored in UTC. " +
            "Must end in the future; overlapping another time-off of the doctor → 409 with details.conflictingTimeOffId.",
          security: doctorSecurity,
          requestBody: { required: true, content: json(ref(createTimeOffBodySchema)) },
          responses: {
            201: { description: "Created (Location header)", content: json(successEnvelope(ref(timeOffResponseSchema))) },
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            404: errorRef("NotFound"),
            409: errorRef("Conflict"),
            415: errorRef("UnsupportedMediaType"),
            422: errorRef("ValidationError"),
          },
        },
      },
      "/doctors/{id}/time-off/{timeOffId}": {
        parameters: parametersFrom(timeOffParamsSchema, "path"),
        delete: {
          tags: ["Availability"],
          summary: "Delete time-off",
          description: "Staff, admin, or the doctor themself.",
          security: doctorSecurity,
          responses: {
            204: { description: "Deleted (no body)" },
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            404: errorRef("NotFound"),
            422: errorRef("ValidationError"),
          },
        },
      },
      "/doctors/{id}/slots": {
        parameters: idParameters,
        get: {
          tags: ["Appointments"],
          summary: "Free future slots of a doctor",
          description:
            "Any signed-in role. Weekly hours cut into slotMinutes slots, minus time-off, booked appointments and the past. " +
            "`from`/`to` are local dates in the clinic's zone (inclusive, at most 31 days).",
          security: doctorSecurity,
          parameters: parametersFrom(slotsQuerySchema, "query"),
          responses: {
            200: { description: "Free slots", content: json(successEnvelope(ref(slotsResponseSchema))) },
            401: errorRef("Unauthorized"),
            404: errorRef("NotFound"),
            422: errorRef("ValidationError"),
          },
        },
      },
      "/appointments": {
        get: {
          tags: ["Appointments"],
          summary: "List appointments (paginated, by start time)",
          description: `Staff and admin: all. Doctors: only their own; patients: only their own (other filters → 403). Page size up to ${MAX_APPOINTMENT_PAGE_SIZE}.`,
          security: doctorSecurity,
          parameters: parametersFrom(listAppointmentsQuerySchema, "query"),
          responses: {
            200: paginatedOf(appointmentResponseSchema, "One page of appointments"),
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            422: errorRef("ValidationError"),
          },
        },
        post: {
          tags: ["Appointments"],
          summary: "Book an appointment",
          description:
            "Staff, admin, or a patient for their own record. `startsAt` must be a free slot from GET /doctors/{id}/slots. " +
            "Send a new Idempotency-Key per booking attempt and the SAME key when retrying: a retry returns the original " +
            "appointment (201, Idempotent-Replayed: true); the same key with a different body → 422 IDEMPOTENCY_KEY_REUSED.",
          security: doctorSecurity,
          parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
          requestBody: { required: true, content: json(ref(bookAppointmentBodySchema)) },
          responses: {
            201: {
              description: "Booked (or the replay of an earlier identical request)",
              headers: {
                ETag: { $ref: "#/components/headers/ETag" },
                "Idempotent-Replayed": { description: '"true" when this answers an earlier request with the same key', schema: { type: "string" } },
              },
              content: json(successEnvelope(ref(appointmentResponseSchema))),
            },
            400: errorRef("BadRequest"),
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            404: errorRef("NotFound"),
            409: errorRef("SlotUnavailable"),
            415: errorRef("UnsupportedMediaType"),
            422: errorRef("ValidationError"),
          },
        },
      },
      "/appointments/{id}": {
        parameters: idParameters,
        get: {
          tags: ["Appointments"],
          summary: "Get an appointment",
          description: "Staff and admin: any (404 if missing). Doctors and patients: only their own; anything else is 403.",
          security: doctorSecurity,
          responses: {
            200: singleAppointmentResponse("The appointment"),
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            404: errorRef("NotFound"),
            422: errorRef("ValidationError"),
          },
        },
        patch: {
          tags: ["Appointments"],
          summary: "Reschedule to another free slot of the same doctor",
          description: "Staff, admin, or the patient. If-Match is REQUIRED (428 without it). Cancelled or started appointments → 409.",
          security: doctorSecurity,
          parameters: [{ ...ifMatchParameter }],
          requestBody: { required: true, content: json(ref(rescheduleBodySchema)) },
          responses: {
            200: singleAppointmentResponse("Rescheduled"),
            400: errorRef("BadRequest"),
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            404: errorRef("NotFound"),
            409: errorRef("SlotUnavailable"),
            412: errorRef("PreconditionFailed"),
            415: errorRef("UnsupportedMediaType"),
            422: errorRef("ValidationError"),
            428: errorRef("PreconditionRequired"),
          },
        },
      },
      "/appointments/{id}/cancel": {
        parameters: idParameters,
        post: {
          tags: ["Appointments"],
          summary: "Cancel an appointment (idempotent)",
          description:
            "Staff, admin, the patient or the doctor. Cancelling a cancelled appointment returns it unchanged (200). " +
            "If-Match is optional. Started appointments → 409. The slot becomes free again.",
          security: doctorSecurity,
          parameters: [ifMatchParameter],
          responses: {
            200: singleAppointmentResponse("Cancelled"),
            400: errorRef("BadRequest"),
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            404: errorRef("NotFound"),
            409: errorRef("Conflict"),
            412: errorRef("PreconditionFailed"),
          },
        },
      },
      "/patients": {
        get: {
          tags: ["Patients"],
          summary: "List or search patients (masked, paginated)",
          description: `Staff and admin. pageSize is capped at ${MAX_PATIENT_PAGE_SIZE}.`,
          security: doctorSecurity,
          parameters: parametersFrom(listPatientsQuerySchema, "query"),
          responses: {
            200: paginatedOf(patientResponseSchema, "One page of patients (masked)"),
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            422: errorRef("ValidationError"),
          },
        },
        post: {
          tags: ["Patients"],
          summary: "Register a patient",
          description: "Staff and admin. The MRN is generated (MRN-000001, ...). Returns 201 with Location and ETag.",
          security: doctorSecurity,
          requestBody: { required: true, content: json(ref(createPatientBodySchema)) },
          responses: {
            201: singlePatientResponse("Created (masked)"),
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            409: errorRef("Conflict"),
            415: errorRef("UnsupportedMediaType"),
            422: errorRef("ValidationError"),
          },
        },
      },
      "/patients/lookup": {
        get: {
          tags: ["Patients"],
          summary: "Caller lookup by phone",
          description: `Staff and admin. Every patient with exactly this E.164 number (families share phones), at most ${MAX_LOOKUP_RESULTS}, masked.`,
          security: doctorSecurity,
          parameters: parametersFrom(lookupPatientsQuerySchema, "query"),
          responses: {
            200: { description: "Matches (possibly none)", content: json(successEnvelope({ type: "array", items: ref(patientResponseSchema) })) },
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            422: errorRef("ValidationError"),
          },
        },
      },
      "/patients/me": {
        get: {
          tags: ["Patients"],
          summary: "My own patient record",
          description: "Patients only: the record linked to the caller's login (userId). 404 if none is linked.",
          security: doctorSecurity,
          responses: {
            200: singlePatientResponse("The caller's record (masked)"),
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            404: errorRef("NotFound"),
          },
        },
      },
      "/patients/{id}": {
        parameters: idParameters,
        get: {
          tags: ["Patients"],
          summary: "Get a patient (masked)",
          description: "Staff and admin: any record (404 if missing). Patients: only their own; anything else is 403, whether or not it exists.",
          security: doctorSecurity,
          responses: {
            200: singlePatientResponse("The patient (masked)"),
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            404: errorRef("NotFound"),
            422: errorRef("ValidationError"),
          },
        },
        patch: {
          tags: ["Patients"],
          summary: "Update a patient",
          description: "Staff and admin. The MRN can't be changed. Send If-Match to avoid overwriting someone else's change.",
          security: doctorSecurity,
          parameters: [ifMatchParameter],
          requestBody: { required: true, content: json(ref(patchPatientBodySchema)) },
          responses: {
            200: singlePatientResponse("Updated (masked)"),
            400: errorRef("BadRequest"),
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            404: errorRef("NotFound"),
            409: errorRef("Conflict"),
            412: errorRef("PreconditionFailed"),
            415: errorRef("UnsupportedMediaType"),
            422: errorRef("ValidationError"),
          },
        },
        delete: {
          tags: ["Patients"],
          summary: "Delete a patient",
          description: "Admin only. The PHI access log of the record is kept.",
          security: doctorSecurity,
          parameters: [ifMatchParameter],
          responses: {
            204: { description: "Deleted (no body)" },
            400: errorRef("BadRequest"),
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            404: errorRef("NotFound"),
            412: errorRef("PreconditionFailed"),
          },
        },
      },
      "/patients/{id}/reveal": {
        parameters: idParameters,
        post: {
          tags: ["Patients"],
          summary: "Reveal one PHI field (audited)",
          description:
            "Staff and admin, or the patient for their own record. Records who revealed which field and when (never the value) " +
            "BEFORE answering; if that record can't be written, nothing is revealed (500). Do not store or log the value.",
          security: doctorSecurity,
          requestBody: { required: true, content: json(ref(revealBodySchema)) },
          responses: {
            200: { description: "The real value", content: json(successEnvelope(ref(revealResponseSchema))) },
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            404: errorRef("NotFound"),
            415: errorRef("UnsupportedMediaType"),
            422: errorRef("ValidationError"),
          },
        },
      },
      "/patients/{id}/access-log": {
        parameters: idParameters,
        get: {
          tags: ["Patients"],
          summary: "PHI access history of a record (newest first)",
          description: "Admin only. Kept after the record is deleted.",
          security: doctorSecurity,
          parameters: parametersFrom(accessLogQuerySchema, "query"),
          responses: {
            200: paginatedOf(phiAccessEntryResponseSchema, "One page of access entries"),
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            422: errorRef("ValidationError"),
          },
        },
      },
      "/chat/rooms": {
        get: {
          tags: ["Chat"],
          summary: "List my chat rooms (newest first, paginated)",
          description: `Only rooms the caller is a member of. pageSize is capped at ${MAX_ROOMS_PAGE_SIZE}.`,
          security: doctorSecurity,
          parameters: parametersFrom(listRoomsQuerySchema, "query"),
          responses: {
            200: {
              description: "One page of rooms",
              content: json(
                successEnvelope({ type: "array", items: ref(chatRoomResponseSchema) }, { pagination: { $ref: "#/components/schemas/Pagination" } }),
              ),
            },
            401: errorRef("Unauthorized"),
            422: errorRef("ValidationError"),
          },
        },
        post: {
          tags: ["Chat"],
          summary: "Create a room (the creator becomes a member)",
          description: "direct: exactly one other member, one room per pair (409 if it exists). group: up to 50 members.",
          security: doctorSecurity,
          requestBody: { required: true, content: json(ref(createRoomBodySchema)) },
          responses: {
            201: { description: "Created", content: json(successEnvelope(ref(chatRoomResponseSchema))) },
            400: errorRef("BadRequest"),
            401: errorRef("Unauthorized"),
            409: errorRef("Conflict"),
            415: errorRef("UnsupportedMediaType"),
            422: errorRef("ValidationError"),
          },
        },
      },
      "/chat/rooms/{id}": {
        parameters: idParameters,
        get: {
          tags: ["Chat"],
          summary: "Get a room",
          description: "Members only. Non-members get 403 whether or not the room exists.",
          security: doctorSecurity,
          responses: {
            200: { description: "The room", content: json(successEnvelope(ref(chatRoomResponseSchema))) },
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
          },
        },
      },
      "/chat/rooms/{id}/members": {
        parameters: idParameters,
        post: {
          tags: ["Chat"],
          summary: "Add members to a group room",
          description: "Existing members or admins. Direct rooms can't change (400). Admins get 404 for a missing room.",
          security: doctorSecurity,
          requestBody: { required: true, content: json(ref(addMembersBodySchema)) },
          responses: {
            200: { description: "The updated room", content: json(successEnvelope(ref(chatRoomResponseSchema))) },
            400: errorRef("BadRequest"),
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            404: errorRef("NotFound"),
            422: errorRef("ValidationError"),
          },
        },
      },
      "/chat/rooms/{id}/messages": {
        parameters: idParameters,
        get: {
          tags: ["Chat"],
          summary: "Message history (cursor-based)",
          description: [
            "Members only. Items are always oldest first.",
            "No cursor: the newest messages. `beforeSequence=N`: older ones. `afterSequence=N`: newer ones (resume).",
            `Follow \`nextCursor\` for the next page in the same direction. limit ≤ ${MAX_HISTORY_LIMIT}.`,
          ].join("\n"),
          security: doctorSecurity,
          parameters: parametersFrom(historyQuerySchema, "query"),
          responses: {
            200: { description: "One page of messages", content: json(successEnvelope(ref(chatHistoryResponseSchema))) },
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            422: errorRef("ValidationError"),
          },
        },
      },
      "/realtime/tickets": {
        post: {
          tags: ["Realtime"],
          summary: "Get a one-time WebSocket ticket",
          description: [
            "For browsers, which can't set headers on a WebSocket upgrade.",
            "Open `websocketPath` within `expiresInMs`; the upgrade consumes the ticket (reuse or expiry → 401).",
            "The response is `Cache-Control: no-store`.",
          ].join("\n"),
          security: doctorSecurity,
          responses: {
            201: {
              description: "Ticket issued",
              content: json(
                successEnvelope({
                  type: "object",
                  required: ["ticket", "expiresAt", "expiresInMs", "websocketPath"],
                  properties: {
                    ticket: { type: "string", pattern: "^rt_[A-Za-z0-9_-]{43}$" },
                    expiresAt: { type: "string", format: "date-time" },
                    expiresInMs: { type: "integer", example: 30000 },
                    websocketPath: { type: "string", example: `${REALTIME_PATH}?ticket=rt_...` },
                  },
                }),
              ),
            },
            401: errorRef("Unauthorized"),
            429: errorRef("TooManyRequests"),
          },
        },
      },
      "/calls": {
        get: {
          tags: ["Calls"],
          summary: "List calls (paginated, newest first by default)",
          description: `Staff and admin only. state=active → calls not ended yet (the Live Calls view). Page size up to ${MAX_CALL_PAGE_SIZE}.`,
          security: doctorSecurity,
          parameters: parametersFrom(listCallsQuerySchema, "query"),
          responses: {
            200: paginatedOf(callResponseSchema, "One page of calls (numbers masked)"),
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            422: errorRef("ValidationError"),
          },
        },
      },
      "/calls/{id}": {
        parameters: idParameters,
        get: {
          tags: ["Calls"],
          summary: "One call, with its Media Stream statistics",
          description: "Staff and admin only. Numbers masked.",
          security: doctorSecurity,
          responses: {
            200: { description: "The call", content: json(successEnvelope(ref(callResponseSchema))) },
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            404: errorRef("NotFound"),
            422: errorRef("ValidationError"),
          },
        },
      },
      "/calls/{id}/transcript": {
        parameters: idParameters,
        get: {
          tags: ["Calls"],
          summary: "The call's transcript: final segments, oldest first (PHI, audited)",
          description: [
            "Staff and admin only. Every read is recorded (who, which call, when; never the text) BEFORE the transcript is",
            "returned: if the audit cannot be written, nothing is returned (500). Cache-Control: no-store.",
            "Text was redacted before it was stored (TRANSCRIPT_REDACTION: card and ID numbers; strict: every 4+ digit run).",
            "Segments are deleted TRANSCRIPT_RETENTION_DAYS after they were spoken (decision D11: call audio is never stored).",
            `Page with \`afterSequence\` (= \`nextAfterSequence\` of the previous page) while \`hasMore\`; limit ≤ ${MAX_TRANSCRIPT_LIMIT}.`,
            "Live: subscribe to the WebSocket channel `calls.transcript.<callId>` (staff/admin): `transcript.interim` (not stored, may",
            "change) and `transcript.segment` (stored). Both are droppable: re-read this page after subscribing.",
          ].join("\n"),
          security: doctorSecurity,
          parameters: parametersFrom(transcriptQuerySchema, "query"),
          responses: {
            200: { description: "One page of segments", content: json(successEnvelope(ref(transcriptResponseSchema))) },
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            404: errorRef("NotFound"),
            422: errorRef("ValidationError"),
          },
        },
      },
      "/telephony/browser-calls/token": {
        post: {
          tags: ["Telephony"],
          summary: "DEVELOPMENT ONLY: a Twilio Voice access token for a browser test call",
          description: [
            "Staff and admin only; not mounted in production (404). For the dashboard's \"Test call\" button (Twilio Voice JS SDK).",
            `The token (HS256 JWT, ${BROWSER_CALL_TOKEN_TTL_SECONDS} s) allows ONE thing: an outgoing call to our TwiML App, which Twilio`,
            "routes to POST /telephony/twilio/voice like a phone call. The identity is a pseudonym (`test_…`), never the user ID.",
            "503 when TWILIO_API_KEY_SID / TWILIO_API_KEY_SECRET / TWILIO_TWIML_APP_SID are not set. Cache-Control: no-store.",
          ].join("\n"),
          security: doctorSecurity,
          responses: {
            200: {
              description: "Token issued",
              content: json(
                successEnvelope({
                  type: "object",
                  required: ["token", "identity", "expiresAt", "ttlSeconds"],
                  properties: {
                    token: { type: "string", description: "Twilio access token (JWT). Give it to the Voice SDK only; never store or log it." },
                    identity: { type: "string", pattern: "^test_[0-9a-f]{20}$" },
                    expiresAt: { type: "string", format: "date-time" },
                    ttlSeconds: { type: "integer", example: BROWSER_CALL_TOKEN_TTL_SECONDS },
                  },
                }),
              ),
            },
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            429: errorRef("TooManyRequests"),
            503: errorRef("ServiceUnavailable"),
          },
        },
      },
      "/telephony/voice-test/calls": {
        post: {
          tags: ["Telephony"],
          summary: "DEVELOPMENT ONLY: start a local voice test call (browser microphone, no Twilio)",
          description: [
            "Staff and admin only; not mounted in production (404) and not reachable through the public tunnel.",
            "Plays Twilio's incoming-call webhook: the call is stored and broadcast on `calls.live` like a phone call",
            "(From = `client:test_…`, a pseudonym). The answer carries what Twilio would read from our TwiML: the call ID",
            "and a one-time stream token (2 minutes). The browser then opens `mediaPath` with `?ticket=` (POST /realtime/tickets)",
            "and sends Twilio-shaped Media Stream events (connected, start with `customParameters` callId + streamToken, media, mark, stop).",
            "Cache-Control: no-store. 503 when telephony is not configured.",
          ].join("\n"),
          security: doctorSecurity,
          responses: {
            201: {
              description: "Call created",
              content: json(
                successEnvelope({
                  type: "object",
                  required: ["callId", "callSid", "accountSid", "streamToken", "mediaPath"],
                  properties: {
                    callId: { type: "string", format: "uuid" },
                    callSid: { type: "string", pattern: "^CA[0-9a-f]{32}$" },
                    accountSid: { type: "string", pattern: "^AC[0-9a-f]{32}$" },
                    streamToken: { type: "string", description: "One-time; for the stream's `start` only. Never store or log it." },
                    mediaPath: { type: "string", example: "/ws/v1/telephony/voice-test" },
                  },
                }),
              ),
            },
            401: errorRef("Unauthorized"),
            403: errorRef("Forbidden"),
            429: errorRef("TooManyRequests"),
            503: errorRef("ServiceUnavailable"),
          },
        },
      },
      "/telephony/twilio/voice": {
        post: {
          tags: ["Telephony"],
          summary: "Twilio: an incoming call (answers TwiML)",
          description: [
            "Called by Twilio, not by apps. No user authentication: the signature authenticates Twilio.",
            `\`${TWILIO_SIGNATURE_HEADER}\` = Base64(HMAC-SHA1(Auth Token, PUBLIC_BASE_URL + path + query + the form parameters sorted by name, each as name + value)).`,
            "The URL is PUBLIC_BASE_URL (e.g. the ngrok domain), never Host / X-Forwarded-*. AccountSid must be this account's (else 403).",
          ].join("\n"),
          parameters: [twilioSignatureParameter],
          requestBody: { required: true, content: { "application/x-www-form-urlencoded": { schema: toJsonSchema(twilioVoiceParamsSchema) } } },
          responses: {
            200: { description: "TwiML: what Twilio should do with the call", content: { "text/xml": { schema: { type: "string" } } } },
            401: errorRef("InvalidSignature"),
            403: errorRef("Forbidden"),
            413: errorRef("PayloadTooLarge"),
            415: errorRef("UnsupportedMediaType"),
            422: errorRef("ValidationError"),
          },
        },
      },
      "/telephony/twilio/status": {
        post: {
          tags: ["Telephony"],
          summary: "Twilio: a call status callback",
          description: "Called by Twilio when a call's status changes. Same signature rules as /telephony/twilio/voice.",
          parameters: [twilioSignatureParameter],
          requestBody: { required: true, content: { "application/x-www-form-urlencoded": { schema: toJsonSchema(twilioStatusParamsSchema) } } },
          responses: {
            204: { description: "Recorded" },
            401: errorRef("InvalidSignature"),
            403: errorRef("Forbidden"),
            413: errorRef("PayloadTooLarge"),
            415: errorRef("UnsupportedMediaType"),
            422: errorRef("ValidationError"),
          },
        },
      },
      "/webhooks/{provider}": {
        parameters: parametersFrom(webhookRequest.params, "path"),
        post: {
          tags: ["Webhooks"],
          summary: "Receive a signed webhook event",
          description: [
            "No user authentication; the HMAC signature authenticates the sender.",
            `\`${SIGNATURE_HEADER}\` = \`v1=\` + hex(HMAC-SHA256(secret, \`<timestamp>.<raw body>\`)),`,
            `\`${TIMESTAMP_HEADER}\` = Unix seconds (must be within 5 minutes).`,
            "Re-sending an event ID returns status `duplicate` without re-processing.",
            "Twilio uses a different scheme (X-Twilio-Signature): see /telephony/twilio/*.",
          ].join("\n"),
          parameters: [
            { name: SIGNATURE_HEADER, in: "header", required: true, schema: { type: "string", example: "v1=5d41402abc4b2a76b9719d911017c592..." } },
            { name: TIMESTAMP_HEADER, in: "header", required: true, schema: { type: "string", example: "1767225600" } },
          ],
          requestBody: { required: true, content: json(ref(internalWebhookEventSchema)) },
          responses: {
            200: { description: "Processed, duplicate or ignored", content: json(successEnvelope(ref(webhookResultSchema))) },
            400: errorRef("BadRequest"),
            401: errorRef("InvalidSignature"),
            404: errorRef("NotFound"),
            409: errorRef("Conflict"),
            413: errorRef("PayloadTooLarge"),
            415: errorRef("UnsupportedMediaType"),
            422: errorRef("ValidationError"),
          },
        },
      },
    },
    components: {
      schemas,
      securitySchemes: {
        devUserId: { type: "apiKey", in: "header", name: DEV_USER_ID_HEADER, description: "DEVELOPMENT ONLY mock user ID" },
        devUserRoles: { type: "apiKey", in: "header", name: DEV_USER_ROLES_HEADER, description: `DEVELOPMENT ONLY roles: ${ROLES.join(", ")}` },
      },
      responses: {
        BadRequest: { description: "Malformed request", content: json({ $ref: "#/components/schemas/ErrorResponse" }) },
        Unauthorized: { description: "Missing or invalid credentials", content: json({ $ref: "#/components/schemas/ErrorResponse" }) },
        InvalidSignature: { description: "Webhook signature missing, invalid or expired", content: json({ $ref: "#/components/schemas/ErrorResponse" }) },
        Forbidden: { description: "Authenticated but not allowed", content: json({ $ref: "#/components/schemas/ErrorResponse" }) },
        NotFound: { description: "Resource not found", content: json({ $ref: "#/components/schemas/ErrorResponse" }) },
        Conflict: { description: "Conflicts with existing state (duplicate email/license, overlapping time-off, event in progress)", content: json({ $ref: "#/components/schemas/ErrorResponse" }) },
        PayloadTooLarge: { description: "Body exceeds the size limit", content: json({ $ref: "#/components/schemas/ErrorResponse" }) },
        UnsupportedMediaType: { description: "Content-Type must be application/json", content: json({ $ref: "#/components/schemas/ErrorResponse" }) },
        ValidationError: { description: "Request failed validation", content: json({ $ref: "#/components/schemas/ValidationErrorResponse" }) },
        TooManyRequests: { description: "Rate limit exceeded (see Retry-After)", content: json({ $ref: "#/components/schemas/ErrorResponse" }) },
        ServiceUnavailable: {
          description: "SERVICE_UNAVAILABLE: a dependency is down; error.details.checks lists each one",
          content: json({ $ref: "#/components/schemas/ErrorResponse" }),
        },
        SlotUnavailable: {
          description: "SLOT_UNAVAILABLE: the slot was taken, is in time-off, or overlaps another booking. Pick another slot.",
          content: json({ $ref: "#/components/schemas/ErrorResponse" }),
        },
        PreconditionRequired: {
          description: "PRECONDITION_REQUIRED: send If-Match with the ETag from your last read.",
          content: json({ $ref: "#/components/schemas/ErrorResponse" }),
        },
        PreconditionFailed: {
          description: "If-Match did not match the current version: someone else changed the resource. Reload it (GET) and retry.",
          content: json({ $ref: "#/components/schemas/ErrorResponse" }),
        },
      },
      headers: {
        ETag: {
          description: 'Version of the returned resource (a strong ETag, e.g. "00000000000007D1"). Send it back in If-Match.',
          schema: { type: "string" },
        },
      },
      parameters: {
        IdempotencyKey: {
          name: "Idempotency-Key",
          in: "header",
          required: true,
          description: "A unique value per booking attempt (e.g. a UUID); reuse it only to retry the SAME request. 1-100 of A-Z a-z 0-9 _ . : -",
          schema: { type: "string", pattern: "^[A-Za-z0-9_.:-]{1,100}$" },
          example: "3f6c1c9e-booking-1",
        },
        IfMatch: {
          name: "If-Match",
          in: "header",
          required: false,
          description: 'Optional. The ETag from your last read (or "*"). If the resource changed since, the request fails with 412 and nothing is written.',
          schema: { type: "string" },
          example: '"00000000000007D1"',
        },
        IfNoneMatch: {
          name: "If-None-Match",
          in: "header",
          required: false,
          description: 'Optional, only "*": create the resource only if it does not exist yet; if it does, the request fails with 412 and nothing is written.',
          schema: { type: "string", enum: ["*"] },
          example: "*",
        },
      },
    },
  };
}
