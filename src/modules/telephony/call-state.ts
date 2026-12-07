import { TWILIO_CALL_STATUSES, type TwilioCallStatus } from "./twilio.schemas.js";

/**
 * The call status state machine. Twilio's status callbacks can arrive late, twice, or out of order
 * (they are separate HTTP requests), so an update is applied only if it moves the call FORWARD:
 *
 *   queued / initiated (0) → ringing (1) → in-progress (2) → completed | busy | failed | no-answer | canceled (3)
 *
 * An end status is final. The one exception: the final callback's CallDuration may arrive after we
 * already ended the call ourselves (the Media Stream stopped) — the same end status then fills in
 * the exact duration. A pure function, so both repositories apply exactly the same rules.
 */
export const CALL_STATUSES = TWILIO_CALL_STATUSES;
export type CallStatus = TwilioCallStatus;

export const ACTIVE_CALL_STATUSES = ["queued", "initiated", "ringing", "in-progress"] as const satisfies readonly CallStatus[];
export const ENDED_CALL_STATUSES = ["completed", "busy", "failed", "no-answer", "canceled"] as const satisfies readonly CallStatus[];

const RANK: Readonly<Record<CallStatus, number>> = {
  queued: 0,
  initiated: 0,
  ringing: 1,
  "in-progress": 2,
  completed: 3,
  busy: 3,
  failed: 3,
  "no-answer": 3,
  canceled: 3,
};

export function isActiveStatus(status: CallStatus): boolean {
  return RANK[status] < 3;
}

export interface CallTimeline {
  status: CallStatus;
  /** UTC ISO: when the call reached in-progress. */
  answeredAt: string | null;
  endedAt: string | null;
  durationSeconds: number | null;
}

export interface StatusUpdate {
  status: CallStatus;
  /** UTC ISO instant of the update. */
  at: string;
  /** Twilio's CallDuration (seconds), on the final callback. */
  durationSeconds?: number;
}

/** The timeline after `update`, or null when the update changes nothing (late, duplicate or backwards). */
export function applyStatusUpdate(current: CallTimeline, update: StatusUpdate): CallTimeline | null {
  if (!isActiveStatus(current.status)) {
    const exactDuration = update.status === current.status && update.durationSeconds !== undefined && update.durationSeconds !== current.durationSeconds;
    return exactDuration ? { ...current, durationSeconds: update.durationSeconds ?? null } : null;
  }
  if (RANK[update.status] <= RANK[current.status]) return null;

  const next: CallTimeline = { ...current, status: update.status };
  if (update.status === "in-progress") next.answeredAt = current.answeredAt ?? update.at;
  if (!isActiveStatus(update.status)) {
    next.endedAt = update.at;
    next.durationSeconds =
      update.durationSeconds ??
      (next.answeredAt === null ? 0 : Math.max(0, Math.round((Date.parse(update.at) - Date.parse(next.answeredAt)) / 1000)));
  }
  return next;
}
