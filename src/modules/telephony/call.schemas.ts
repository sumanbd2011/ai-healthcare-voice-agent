import { z } from "zod";

import type { RequestSchemas } from "../../middleware/validate-request.middleware.js";
import { paginationQueryShape, SORT_ORDERS, uuidParamsSchema } from "../../utils/common-schemas.js";
import { instantSchema } from "../availability/availability.schemas.js";
import { HANDOFF_REASONS } from "../conversation/receptionist/call-session.js";
import { CALL_STATUSES } from "./call-state.js";
import { CALLER_MATCHES } from "./call.repository.js";
import { TWILIO_DIRECTIONS } from "./twilio.schemas.js";

/** Single source of truth for call DTOs: validation, DTO types and the OpenAPI document. */

export const DEFAULT_CALL_PAGE_SIZE = 20;
export const MAX_CALL_PAGE_SIZE = 100;
export const CALL_STATES = ["active", "ended"] as const;

export const listCallsQuerySchema = z.object({
  ...paginationQueryShape({ defaultPageSize: DEFAULT_CALL_PAGE_SIZE, maxPageSize: MAX_CALL_PAGE_SIZE }),
  state: z.enum(CALL_STATES).optional().describe("active = not ended yet (live calls); ended = finished"),
  status: z.enum(CALL_STATUSES).optional(),
  patientId: z.guid().optional().describe("Only calls matched to this patient"),
  startedFrom: instantSchema.optional().describe("Calls started at or after this instant"),
  startedTo: instantSchema.optional().describe("Calls started before this instant"),
  sortOrder: z.enum(SORT_ORDERS).default("desc").describe("By start time (newest first by default)"),
});

const maskedNumber = z.string().describe("Masked: only the last 4 digits (PHI)").meta({ example: "***0123" });

export const callResponseSchema = z
  .object({
    id: z.guid(),
    callSid: z.string().describe("Twilio CallSid").meta({ example: "CA0123456789abcdef0123456789abcdef" }),
    direction: z.enum(TWILIO_DIRECTIONS),
    fromMasked: maskedNumber,
    toMasked: maskedNumber,
    status: z.enum(CALL_STATUSES),
    active: z.boolean().describe("Not ended yet"),
    patientId: z.guid().nullable().describe("Set when exactly one patient has the caller's number"),
    callerMatch: z.enum(CALLER_MATCHES).describe("How many patients have the caller's number"),
    startedAt: z.iso.datetime(),
    answeredAt: z.iso.datetime().nullable(),
    endedAt: z.iso.datetime().nullable(),
    durationSeconds: z.number().int().nullable(),
    stream: z.object({
      streamSid: z.string().nullable(),
      startedAt: z.iso.datetime().nullable(),
      endedAt: z.iso.datetime().nullable(),
      mediaFrames: z.number().int().describe("Audio frames received (20 ms each)"),
      audioSeconds: z.number().describe("Caller audio received, from the μ-law byte count (8000 bytes per second)"),
    }),
    handoff: z
      .object({ reason: z.enum(HANDOFF_REASONS), at: z.iso.datetime() })
      .nullable()
      .describe("The voice agent handed the call to staff (first reason, when); null = not handed off"),
    updatedAt: z.iso.datetime(),
  })
  .meta({ id: "CallResponse" });

export type ListCallsQueryDto = z.output<typeof listCallsQuerySchema>;
export type CallResponseDto = z.output<typeof callResponseSchema>;

export const listCallsRequest = { query: listCallsQuerySchema } satisfies RequestSchemas;
export const callIdRequest = { params: uuidParamsSchema } satisfies RequestSchemas;
