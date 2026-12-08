import { createHash, randomBytes } from "node:crypto";

import { TWILIO_MEDIA_PATH } from "../../constants/app.js";
import type { TelephonyConfig } from "../../interfaces/app-config.interface.js";
import { AppError } from "../../utils/app-error.js";
import { logger } from "../../utils/logger.js";
import { maskPhone } from "../../utils/mask-phone.js";
import type { PaginationMeta } from "../../types/api-response.types.js";
import { buildPaginationMeta } from "../../utils/pagination.js";
import type { PatientRepository } from "../patients/patient.repository.js";
import type { StatusUpdate } from "./call-state.js";
import { toCallResponse } from "./call.mapper.js";
import type { CallEntity, CallerMatch, CallRepository } from "./call.repository.js";
import type { CallResponseDto, ListCallsQueryDto } from "./call.schemas.js";
import { connectStream } from "./twiml.js";
import type { TwilioWebhookHandlers } from "./twilio.routes.js";
import type { TwilioStatusParams, TwilioVoiceParams } from "./twilio.schemas.js";

/** How long the TwiML's one-time stream token is valid: Twilio connects within a second or two. */
export const STREAM_TOKEN_TTL_MS = 2 * 60_000;

/**
 * A call that never got its Media Stream (the stream token lives 2 minutes) and is still "ringing"
 * after this long will never start: only Twilio's final status callback would end it, and that
 * callback can be lost (server down, tunnel closed).
 */
export const STALE_UNANSWERED_CALL_MS = 10 * 60_000;
/**
 * Twilio ends a call at its time limit: 4 hours by default (TimeLimit = 14400 s). An answered call
 * still "active" well after that lost its end (e.g. the process crashed mid-call).
 */
export const STALE_ANSWERED_CALL_MS = (4 * 60 + 15) * 60_000;

const E164 = /^\+[1-9]\d{7,14}$/;

/** Called after every change of a call (the live-calls channel, step 4.3). Must not throw. */
export type CallChangeListener = (call: CallEntity) => void;

/** What a Media Stream's `start` message claims (customParameters carry callId + streamToken). */
export interface StreamAttachment {
  callSid: string;
  callId: string;
  streamToken: string;
  streamSid: string;
}

/** What the Media Streams server needs from the call module. */
export type MediaStreamCallbacks = Pick<CallService, "attachStream" | "detachStream">;

export interface CallServiceOptions {
  calls: CallRepository;
  patients: PatientRepository;
  telephony: TelephonyConfig;
  now?: () => Date;
  onCallChanged?: CallChangeListener;
}

/** Lowercase hex SHA-256: what is stored (CK_Calls_StreamTokenHash). */
export function hashStreamToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** wss://PUBLIC_HOST/ws/v1/twilio/media (ws:// for a plain-http development URL). */
export function mediaStreamUrl(publicBaseUrl: string): string {
  return `${publicBaseUrl.replace(/^https:/, "wss:").replace(/^http:/, "ws:")}${TWILIO_MEDIA_PATH}`;
}

/**
 * Phone calls: the Twilio webhooks (incoming call → TwiML, status callbacks), the Media Stream's
 * start and end (step 4.3), and the staff REST views. Phone numbers are PHI: only masked in logs.
 */
export class CallService implements TwilioWebhookHandlers {
  private readonly calls: CallRepository;
  private readonly patients: PatientRepository;
  private readonly telephony: TelephonyConfig;
  private readonly now: () => Date;
  private readonly onCallChanged: CallChangeListener;

  constructor({ calls, patients, telephony, now = () => new Date(), onCallChanged = () => undefined }: CallServiceOptions) {
    this.calls = calls;
    this.patients = patients;
    this.telephony = telephony;
    this.now = now;
    this.onCallChanged = onCallChanged;
  }

  /**
   * POST /voice. Stores the call (a retried webhook keeps the same call), looks the caller up by
   * phone, and answers <Connect><Stream> with a NEW one-time stream token (only its hash is stored).
   */
  async incomingCall(params: TwilioVoiceParams): Promise<string> {
    const { call, streamToken } = await this.acceptIncomingCall(params);
    return connectStream(mediaStreamUrl(this.telephony.publicBaseUrl), { callId: call.id, streamToken });
  }

  /**
   * Everything `incomingCall` does except writing the TwiML: what the dev-only local voice test
   * (step 5.1) calls, so its calls are stored, looked up and broadcast exactly like Twilio's.
   */
  async acceptIncomingCall(params: TwilioVoiceParams): Promise<{ call: CallEntity; streamToken: string }> {
    const { patientId, callerMatch } = await this.lookUpCaller(params.From);
    const streamToken = randomBytes(32).toString("base64url");
    const at = this.now();
    const { call, created } = await this.calls.upsertInbound({
      callSid: params.CallSid,
      accountSid: params.AccountSid,
      direction: params.Direction,
      fromNumber: params.From,
      toNumber: params.To,
      status: params.CallStatus,
      patientId,
      callerMatch,
      startedAt: at.toISOString(),
      streamTokenHash: hashStreamToken(streamToken),
      streamTokenExpiresAt: new Date(at.getTime() + STREAM_TOKEN_TTL_MS).toISOString(),
    });
    logger.info(created ? "Incoming call" : "Incoming call webhook retried", {
      callId: call.id,
      callSid: call.callSid,
      fromMasked: maskPhone(call.fromNumber),
      callerMatch,
      ...(call.patientId === null ? {} : { patientId: call.patientId }),
    });
    this.notify(call);
    return { call, streamToken };
  }

  /** POST /status. Late, duplicate and backwards callbacks change nothing (call-state.ts). */
  async statusChanged(params: TwilioStatusParams): Promise<void> {
    const update: StatusUpdate = {
      status: params.CallStatus,
      at: this.now().toISOString(),
      ...(params.CallDuration === undefined ? {} : { durationSeconds: Number(params.CallDuration) }),
    };
    const result = await this.calls.applyStatus(params.CallSid, update);
    if (result === undefined) {
      // A status for a call we never saw (e.g. the voice webhook points elsewhere): nothing to update.
      logger.warn("Status callback for an unknown call", { callSid: params.CallSid, status: params.CallStatus });
      return;
    }
    logger.info(result.changed ? "Call status changed" : "Call status callback ignored (not newer)", {
      callId: result.call.id,
      callSid: params.CallSid,
      status: params.CallStatus,
    });
    if (result.changed) this.notify(result.call);
  }

  /**
   * The Media Stream's `start` message: the one-time token from the TwiML must match (and is
   * consumed, even when the rest does not match: a tampered start burns it) and `callId` must be
   * this call's. Marks the call in progress. `undefined` = refuse the stream.
   */
  async attachStream({ callSid, callId, streamToken, streamSid }: StreamAttachment): Promise<CallEntity | undefined> {
    const at = this.now().toISOString();
    const call = await this.calls.consumeStreamToken(callSid, hashStreamToken(streamToken), at);
    if (call === undefined || call.id !== callId.toLowerCase()) return undefined;
    await this.calls.recordStreamStart(callSid, streamSid, at);
    const result = await this.calls.applyStatus(callSid, { status: "in-progress", at });
    const current = result?.call ?? (await this.calls.findByCallSid(callSid));
    if (current !== undefined) this.notify(current);
    return current;
  }

  /**
   * The stream ended (`stop`, or the socket closed). With <Connect><Stream> nothing follows, so the
   * call is over: it is marked completed; Twilio's own final status callback, if configured, may
   * still correct the duration (call-state.ts).
   */
  async detachStream(callSid: string, stats: { mediaFrames: number; mediaBytes: number }): Promise<void> {
    const at = this.now().toISOString();
    await this.calls.recordStreamEnd(callSid, { at, ...stats });
    await this.calls.applyStatus(callSid, { status: "completed", at });
    const call = await this.calls.findByCallSid(callSid);
    if (call !== undefined) this.notify(call);
  }

  /**
   * Maintenance (MaintenanceService task "stale-calls"): ends at most `limit` calls that can no
   * longer be live, so ghost calls do not stay on Live calls for ever. Never started → "failed";
   * answered but past Twilio's time limit → "completed". Through the same forward-only state
   * machine as every other update (a real end that arrives first wins), and broadcast like one.
   * Returns how many calls it ended.
   */
  async endStaleCalls(limit: number): Promise<number> {
    const now = this.now();
    const page = await this.calls.findPage({
      state: "active",
      startedTo: new Date(now.getTime() - STALE_UNANSWERED_CALL_MS).toISOString(),
      sortOrder: "asc",
      page: 1,
      pageSize: limit,
    });
    const answeredCutoff = now.getTime() - STALE_ANSWERED_CALL_MS;
    let ended = 0;
    for (const call of page.items) {
      const neverStarted = call.answeredAt === null;
      if (!neverStarted && Date.parse(call.startedAt) >= answeredCutoff) continue;
      const result = await this.calls.applyStatus(call.callSid, { status: neverStarted ? "failed" : "completed", at: now.toISOString() });
      if (result?.changed !== true) continue;
      ended += 1;
      logger.warn("Ended a stale call (its end was never reported)", { callId: call.id, callSid: call.callSid, status: result.call.status });
      this.notify(result.call);
    }
    return ended;
  }

  async list(query: ListCallsQueryDto): Promise<{ items: CallResponseDto[]; pagination: PaginationMeta }> {
    const page = await this.calls.findPage(query);
    return { items: page.items.map(toCallResponse), pagination: buildPaginationMeta(page.totalRecords, query) };
  }

  async getById(id: string): Promise<CallResponseDto> {
    const call = await this.calls.findById(id);
    if (call === undefined) throw AppError.notFound("Call not found");
    return toCallResponse(call);
  }

  /** Families share phones: link a patient only when exactly one has the caller's number. */
  private async lookUpCaller(from: string): Promise<{ patientId: string | null; callerMatch: CallerMatch }> {
    if (!E164.test(from)) return { patientId: null, callerMatch: "none" };
    const matches = await this.patients.findByPhone(from, 2);
    if (matches.length === 1) return { patientId: matches[0]?.id ?? null, callerMatch: "single" };
    return { patientId: null, callerMatch: matches.length === 0 ? "none" : "multiple" };
  }

  private notify(call: CallEntity): void {
    try {
      this.onCallChanged(call);
    } catch (error) {
      logger.warn("Call change listener failed", { callId: call.id, error: error instanceof Error ? error.message : "unknown" });
    }
  }
}
