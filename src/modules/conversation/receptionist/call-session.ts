import type { AuthenticatedUser } from "../../../interfaces/auth.interface.js";
import { logger } from "../../../utils/logger.js";

/** Wrong name/date-of-birth answers allowed per call before verification is locked (then: a human). */
export const MAX_VERIFICATION_ATTEMPTS = 3;

/** Reasons the MODEL may give (`transfer_to_human`). */
export const MODEL_HANDOFF_REASONS = ["caller-request", "emergency", "cannot-help", "verification-failed"] as const;
/** Plus the agent's own: a per-call limit was reached (step 6.3). */
export const HANDOFF_REASONS = [...MODEL_HANDOFF_REASONS, "limit-reached"] as const;
export type HandoffReason = (typeof HANDOFF_REASONS)[number];

export interface Handoff {
  reason: HandoffReason;
  at: Date;
}

export interface CallSessionOptions {
  callId: string;
  /** The number the call comes from, E.164; null for a browser/test call (`client:…`). PHI: never sent to the model. */
  callerPhone: string | null;
  now?: () => Date;
  /** Told once, when the agent first asks for a human (Phase 6.3/6.6 wire the transfer + the staff alert). */
  onHandoff?: (handoff: Handoff) => void;
}

const E164 = /^\+[1-9]\d{7,14}$/;

/**
 * What the agent knows about ONE call, outside the model: the model's words are untrusted, so who
 * the caller is verified as lives here, in code, and every patient tool checks it.
 *
 * The agent acts through the Phase 2 services as its own principal (`voice-agent:<callId>`, staff
 * rights, method "system"); the receptionist tools narrow that to the verified patient's records.
 * `CreatedBy`/`CancelledBy` then show which call made a change.
 */
export class CallSession {
  readonly callId: string;
  readonly callerPhone: string | null;
  readonly actor: AuthenticatedUser;
  private readonly now: () => Date;
  private readonly onHandoff: ((handoff: Handoff) => void) | undefined;
  private verified: string | null = null;
  private failures = 0;
  private handoffRequest: Handoff | null = null;

  constructor({ callId, callerPhone, now = () => new Date(), onHandoff }: CallSessionOptions) {
    this.callId = callId.toLowerCase();
    this.callerPhone = callerPhone !== null && E164.test(callerPhone) ? callerPhone : null;
    this.actor = { id: `voice-agent:${this.callId}`, roles: ["staff"], method: "system" };
    this.now = now;
    this.onHandoff = onHandoff;
  }

  /** The patient the caller proved to be (or is calling for), or null. */
  get verifiedPatientId(): string | null {
    return this.verified;
  }

  get failedVerifications(): number {
    return this.failures;
  }

  get verificationLocked(): boolean {
    return this.failures >= MAX_VERIFICATION_ATTEMPTS;
  }

  get handoff(): Handoff | null {
    return this.handoffRequest;
  }

  /** A successful check. A later one may switch patient (a parent calling for a child proves the child's details). */
  markVerified(patientId: string): void {
    this.verified = patientId.toLowerCase();
    logger.info("Caller identity verified", { callId: this.callId, patientId: this.verified });
  }

  /** A failed check. Returns the attempts left. */
  markVerificationFailed(): number {
    this.failures += 1;
    logger.warn("Caller identity check failed", { callId: this.callId, attempt: this.failures });
    return Math.max(0, MAX_VERIFICATION_ATTEMPTS - this.failures);
  }

  /** The first request wins (the reason a human is needed); later ones change nothing. */
  requestHandoff(reason: HandoffReason): Handoff {
    if (this.handoffRequest !== null) return this.handoffRequest;
    this.handoffRequest = { reason, at: this.now() };
    logger.info("Handoff to staff requested", { callId: this.callId, reason });
    try {
      this.onHandoff?.(this.handoffRequest);
    } catch (error) {
      // The listener's failure must not make the agent think the transfer failed.
      logger.error("Handoff listener failed", { callId: this.callId, error: error instanceof Error ? error.name : "unknown" });
    }
    return this.handoffRequest;
  }
}
