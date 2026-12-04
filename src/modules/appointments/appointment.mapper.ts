import { toLocalString } from "../availability/clinic-time.js";
import type { AppointmentEntity } from "./appointment.repository.js";
import type { AppointmentResponseDto } from "./appointment.schemas.js";

/** Entity → response DTO (explicit field copy; idempotency key and request hash stay internal). */
export function toAppointmentResponse(item: AppointmentEntity, timeZone: string): AppointmentResponseDto {
  return {
    id: item.id,
    doctorId: item.doctorId,
    patientId: item.patientId,
    startsAt: item.startsAt,
    endsAt: item.endsAt,
    localStartsAt: toLocalString(Temporal.Instant.from(item.startsAt), timeZone),
    localEndsAt: toLocalString(Temporal.Instant.from(item.endsAt), timeZone),
    status: item.status,
    reason: item.reason,
    createdBy: item.createdBy,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    cancelledAt: item.cancelledAt,
    cancelledBy: item.cancelledBy,
  };
}
