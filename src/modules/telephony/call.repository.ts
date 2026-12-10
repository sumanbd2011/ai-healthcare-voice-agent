import { randomUUID } from "node:crypto";

import { nextVersion } from "../../repositories/memory-version.js";
import { paginateArray, type PageRequest, type PageResult } from "../../utils/pagination.js";
import type { HandoffReason } from "../conversation/receptionist/call-session.js";
import type { PatientRepository } from "../patients/patient.repository.js";
import { applyStatusUpdate, isActiveStatus, type CallStatus, type StatusUpdate } from "./call-state.js";
import type { TWILIO_DIRECTIONS } from "./twilio.schemas.js";

export const CALLER_MATCHES = ["none", "single", "multiple"] as const;
export type CallerMatch = (typeof CALLER_MATCHES)[number];
export type CallDirection = (typeof TWILIO_DIRECTIONS)[number];

/** One phone call. fromNumber / toNumber are PHI: never logged; the API masks them. */
export interface CallEntity {
  id: string;
  callSid: string;
  accountSid: string;
  direction: CallDirection;
  fromNumber: string;
  toNumber: string;
  status: CallStatus;
  /** The caller lookup: set when exactly one patient has this phone number. */
  patientId: string | null;
  callerMatch: CallerMatch;
  startedAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  durationSeconds: number | null;
  streamSid: string | null;
  streamStartedAt: string | null;
  streamEndedAt: string | null;
  mediaFrames: number;
  mediaBytes: number;
  /** The voice agent handed the call to staff (step 6.6): the first reason, and when. */
  handoff: CallHandoff | null;
  createdAt: string;
  updatedAt: string;
  version: string;
}

export interface CallHandoff {
  reason: HandoffReason;
  at: string;
}

export interface NewInboundCall {
  callSid: string;
  accountSid: string;
  direction: CallDirection;
  fromNumber: string;
  toNumber: string;
  status: CallStatus;
  patientId: string | null;
  callerMatch: CallerMatch;
  /** UTC ISO; also CreatedAt / UpdatedAt. */
  startedAt: string;
  /** Lowercase hex SHA-256 of the one-time Media Stream token (the token itself is never stored). */
  streamTokenHash: string;
  streamTokenExpiresAt: string;
}

export interface StreamEnd {
  at: string;
  mediaFrames: number;
  mediaBytes: number;
}

export interface CallListQuery extends PageRequest {
  /** active = not ended yet (queued … in-progress); ended = completed, busy, failed, no-answer, canceled. */
  state?: "active" | "ended";
  status?: CallStatus;
  patientId?: string;
  /** StartedAt >= startedFrom and < startedTo (UTC ISO). */
  startedFrom?: string;
  startedTo?: string;
  sortOrder: "asc" | "desc";
}

/**
 * Data-access contract (tests/contracts/call-repository.contract.ts).
 * - upsertInbound: a new CallSid → created; a known one (Twilio retried the webhook) → the same call
 *   with a NEW stream token (the earlier TwiML answer may never have arrived).
 * - applyStatus: the state machine in call-state.ts, applied atomically; `changed` = false for late,
 *   duplicate or backwards updates. `undefined` = unknown CallSid.
 * - consumeStreamToken: matches hash + not expired → clears it (single use) and returns the call.
 * - recordHandoff: the FIRST handoff is kept (a later one returns the call unchanged); `undefined` = unknown id.
 * - Sorted by StartedAt then Id. Deleting a patient keeps their calls (patientId → null).
 */
export interface CallRepository {
  upsertInbound(input: NewInboundCall): Promise<{ call: CallEntity; created: boolean }>;
  findById(id: string): Promise<CallEntity | undefined>;
  findByCallSid(callSid: string): Promise<CallEntity | undefined>;
  applyStatus(callSid: string, update: StatusUpdate): Promise<{ call: CallEntity; changed: boolean } | undefined>;
  consumeStreamToken(callSid: string, tokenHash: string, now: string): Promise<CallEntity | undefined>;
  recordStreamStart(callSid: string, streamSid: string, at: string): Promise<CallEntity | undefined>;
  recordStreamEnd(callSid: string, end: StreamEnd): Promise<CallEntity | undefined>;
  recordHandoff(id: string, handoff: CallHandoff): Promise<CallEntity | undefined>;
  findPage(query: CallListQuery): Promise<PageResult<CallEntity>>;
}

interface StoredCall extends CallEntity {
  streamTokenHash: string | null;
  streamTokenExpiresAt: string | null;
}

function publicView({ streamTokenHash: _hash, streamTokenExpiresAt: _expires, ...call }: StoredCall): CallEntity {
  return structuredClone(call);
}

/** Lookups are exact: SIDs are case-sensitive (like the BIN2 column). IDs are GUIDs (case-insensitive). */
export class InMemoryCallRepository implements CallRepository {
  private readonly patients: PatientRepository;
  private readonly bySid = new Map<string, StoredCall>();

  constructor(patients: PatientRepository) {
    this.patients = patients;
  }

  /** Like ON DELETE SET NULL: a deleted patient's calls stay, without the link. */
  private async view(call: StoredCall): Promise<CallEntity> {
    if (call.patientId !== null && (await this.patients.findById(call.patientId)) === undefined) {
      call.patientId = null;
    }
    return publicView(call);
  }

  private touch(call: StoredCall, at: string): void {
    call.updatedAt = at;
    call.version = nextVersion();
  }

  async upsertInbound(input: NewInboundCall): Promise<{ call: CallEntity; created: boolean }> {
    const existing = this.bySid.get(input.callSid);
    if (existing !== undefined) {
      existing.streamTokenHash = input.streamTokenHash;
      existing.streamTokenExpiresAt = input.streamTokenExpiresAt;
      this.touch(existing, input.startedAt);
      return { call: await this.view(existing), created: false };
    }
    const call: StoredCall = {
      id: randomUUID(),
      callSid: input.callSid,
      accountSid: input.accountSid,
      direction: input.direction,
      fromNumber: input.fromNumber,
      toNumber: input.toNumber,
      status: input.status,
      patientId: input.patientId?.toLowerCase() ?? null,
      callerMatch: input.callerMatch,
      startedAt: input.startedAt,
      answeredAt: input.status === "in-progress" ? input.startedAt : null,
      endedAt: null,
      durationSeconds: null,
      streamSid: null,
      streamStartedAt: null,
      streamEndedAt: null,
      mediaFrames: 0,
      mediaBytes: 0,
      handoff: null,
      createdAt: input.startedAt,
      updatedAt: input.startedAt,
      version: nextVersion(),
      streamTokenHash: input.streamTokenHash,
      streamTokenExpiresAt: input.streamTokenExpiresAt,
    };
    this.bySid.set(call.callSid, call);
    return { call: await this.view(call), created: true };
  }

  async findById(id: string): Promise<CallEntity | undefined> {
    const wanted = id.toLowerCase();
    for (const call of this.bySid.values()) if (call.id === wanted) return this.view(call);
    return undefined;
  }

  async findByCallSid(callSid: string): Promise<CallEntity | undefined> {
    const call = this.bySid.get(callSid);
    return call === undefined ? undefined : this.view(call);
  }

  async applyStatus(callSid: string, update: StatusUpdate): Promise<{ call: CallEntity; changed: boolean } | undefined> {
    const call = this.bySid.get(callSid);
    if (call === undefined) return undefined;
    const next = applyStatusUpdate(call, update);
    if (next !== null) {
      Object.assign(call, next);
      this.touch(call, update.at);
    }
    return { call: await this.view(call), changed: next !== null };
  }

  async consumeStreamToken(callSid: string, tokenHash: string, now: string): Promise<CallEntity | undefined> {
    const call = this.bySid.get(callSid);
    // Comparing HASHES: timing reveals nothing about the token (like the SQL WHERE clause).
    if (call === undefined || call.streamTokenHash !== tokenHash || call.streamTokenExpiresAt === null) return undefined;
    if (call.streamTokenExpiresAt <= now) return undefined;
    call.streamTokenHash = null;
    call.streamTokenExpiresAt = null;
    this.touch(call, now);
    return this.view(call);
  }

  async recordStreamStart(callSid: string, streamSid: string, at: string): Promise<CallEntity | undefined> {
    const call = this.bySid.get(callSid);
    if (call === undefined) return undefined;
    call.streamSid = streamSid;
    call.streamStartedAt = at;
    this.touch(call, at);
    return this.view(call);
  }

  async recordStreamEnd(callSid: string, end: StreamEnd): Promise<CallEntity | undefined> {
    const call = this.bySid.get(callSid);
    if (call === undefined) return undefined;
    call.streamEndedAt = end.at;
    call.mediaFrames = end.mediaFrames;
    call.mediaBytes = end.mediaBytes;
    this.touch(call, end.at);
    return this.view(call);
  }

  async recordHandoff(id: string, handoff: CallHandoff): Promise<CallEntity | undefined> {
    const call = [...this.bySid.values()].find((stored) => stored.id === id.toLowerCase());
    if (call === undefined) return undefined;
    if (call.handoff === null) {
      call.handoff = { ...handoff };
      this.touch(call, handoff.at);
    }
    return this.view(call);
  }

  async findPage(query: CallListQuery): Promise<PageResult<CallEntity>> {
    const direction = query.sortOrder === "asc" ? 1 : -1;
    const matching: CallEntity[] = [];
    for (const stored of this.bySid.values()) {
      const call = await this.view(stored);
      if (query.state === "active" && !isActiveStatus(call.status)) continue;
      if (query.state === "ended" && isActiveStatus(call.status)) continue;
      if (query.status !== undefined && call.status !== query.status) continue;
      if (query.patientId !== undefined && call.patientId !== query.patientId.toLowerCase()) continue;
      if (query.startedFrom !== undefined && call.startedAt < query.startedFrom) continue;
      if (query.startedTo !== undefined && call.startedAt >= query.startedTo) continue;
      matching.push(call);
    }
    matching.sort((a, b) => direction * (a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id)));
    return paginateArray(matching, query);
  }
}
