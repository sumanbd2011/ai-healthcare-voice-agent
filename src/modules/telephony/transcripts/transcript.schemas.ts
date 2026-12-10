import { z } from "zod";

import type { RequestSchemas } from "../../../middleware/validate-request.middleware.js";
import { uuidParamsSchema } from "../../../utils/common-schemas.js";
import { agentTurnSchema } from "./agent-turn.js";
import { TRANSCRIPT_SPEAKERS, type TranscriptSegmentEntity } from "./transcript.repository.js";

/** Single source of truth for transcript DTOs: validation, DTO types and the OpenAPI document. */

export const DEFAULT_TRANSCRIPT_LIMIT = 200;
export const MAX_TRANSCRIPT_LIMIT = 500;

export const transcriptQuerySchema = z.object({
  afterSequence: z.coerce
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .default(0)
    .describe("Segments with sequence > afterSequence (oldest first); 0 = from the start"),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_TRANSCRIPT_LIMIT)
    .default(DEFAULT_TRANSCRIPT_LIMIT)
    .describe(`Segments per page (maximum ${MAX_TRANSCRIPT_LIMIT})`),
});

export const transcriptSegmentResponseSchema = z
  .object({
    sequence: z.int().describe("1, 2, 3 … per call, without gaps"),
    speaker: z.enum(TRANSCRIPT_SPEAKERS),
    text: z.string().describe("PHI. Redacted (TRANSCRIPT_REDACTION) before it was stored"),
    startMs: z.int().describe("Position in the call audio (ms from the stream's start)"),
    endMs: z.int(),
    confidence: z.number().nullable().describe("0–1, when the speech-to-text provider reports one"),
    redactions: z.int().describe("Items redaction replaced in this segment"),
    agentTurn: agentTurnSchema.nullable().describe("Agent segments: how the reply came about (no PHI); null for the caller"),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: "TranscriptSegmentResponse" });

export const transcriptResponseSchema = z
  .object({
    callId: z.guid(),
    items: z.array(transcriptSegmentResponseSchema).describe("Final segments, oldest first"),
    hasMore: z.boolean().describe("More segments follow: ask again with nextAfterSequence"),
    nextAfterSequence: z.int().describe("afterSequence for the next page (the last sequence returned, or the one you sent)"),
    retentionDays: z.int().describe("Segments are deleted this many days after they were spoken (TRANSCRIPT_RETENTION_DAYS)"),
  })
  .meta({ id: "TranscriptResponse" });

export const transcriptInterimSchema = z
  .object({
    callId: z.guid(),
    segment: z.int().describe("The speech-to-text utterance number (not yet a stored sequence)"),
    speaker: z.enum(TRANSCRIPT_SPEAKERS),
    text: z.string().describe("PHI, redacted. May still change; replaced by the next interim or the final"),
    startMs: z.int(),
    endMs: z.int(),
  })
  .meta({ id: "TranscriptInterim" });

export type TranscriptQueryDto = z.output<typeof transcriptQuerySchema>;
export type TranscriptSegmentResponseDto = z.output<typeof transcriptSegmentResponseSchema>;
export type TranscriptResponseDto = z.output<typeof transcriptResponseSchema>;
export type TranscriptInterimDto = z.output<typeof transcriptInterimSchema>;

export const transcriptRequest = { params: uuidParamsSchema, query: transcriptQuerySchema } satisfies RequestSchemas;

/** Explicit field copy: the entity's id and callId stay inside (the call is in the path). */
export function toTranscriptSegmentResponse(segment: TranscriptSegmentEntity): TranscriptSegmentResponseDto {
  return {
    sequence: segment.sequence,
    speaker: segment.speaker,
    text: segment.text,
    startMs: segment.startMs,
    endMs: segment.endMs,
    confidence: segment.confidence,
    redactions: segment.redactions,
    agentTurn: segment.agentTurn === null ? null : structuredClone(segment.agentTurn),
    createdAt: segment.createdAt,
  };
}
