import { maskPhone } from "../../utils/mask-phone.js";
import { isActiveStatus } from "./call-state.js";
import type { CallEntity } from "./call.repository.js";
import type { CallResponseDto } from "./call.schemas.js";

/** μ-law 8 kHz mono: one byte per sample, 8000 bytes per second. */
const MULAW_BYTES_PER_SECOND = 8000;

/** Entity → DTO by explicit copying. Phone numbers leave only masked (PHI). */
export function toCallResponse(call: CallEntity): CallResponseDto {
  return {
    id: call.id,
    callSid: call.callSid,
    direction: call.direction,
    fromMasked: maskPhone(call.fromNumber),
    toMasked: maskPhone(call.toNumber),
    status: call.status,
    active: isActiveStatus(call.status),
    patientId: call.patientId,
    callerMatch: call.callerMatch,
    startedAt: call.startedAt,
    answeredAt: call.answeredAt,
    endedAt: call.endedAt,
    durationSeconds: call.durationSeconds,
    stream: {
      streamSid: call.streamSid,
      startedAt: call.streamStartedAt,
      endedAt: call.streamEndedAt,
      mediaFrames: call.mediaFrames,
      audioSeconds: Math.round((call.mediaBytes / MULAW_BYTES_PER_SECOND) * 100) / 100,
    },
    handoff: call.handoff === null ? null : { reason: call.handoff.reason, at: call.handoff.at },
    updatedAt: call.updatedAt,
  };
}
