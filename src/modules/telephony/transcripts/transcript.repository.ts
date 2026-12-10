import { randomUUID } from "node:crypto";

import type { ExpiringStore } from "../../../interfaces/maintenance.interface.js";
import type { CallRepository } from "../call.repository.js";
import type { AgentTurnRecord } from "./agent-turn.js";

export const TRANSCRIPT_SPEAKERS = ["caller", "agent"] as const;
export type TranscriptSpeaker = (typeof TRANSCRIPT_SPEAKERS)[number];

/** Longest text kept per segment (NVARCHAR(4000)); a longer utterance is cut (about 5 minutes of speech). */
export const TRANSCRIPT_TEXT_MAX = 4000;

/** One final utterance of a call. `text` is PHI (already redacted): never logged. */
export interface TranscriptSegmentEntity {
  id: string;
  callId: string;
  /** 1, 2, 3 … per call, without gaps. */
  sequence: number;
  speaker: TranscriptSpeaker;
  text: string;
  /** Position in the call's audio (ms since the stream's first frame). */
  startMs: number;
  endMs: number;
  confidence: number | null;
  /** How many items redaction replaced in this segment. */
  redactions: number;
  /** Agent segments (step 6.6): how the reply came about (no PHI). Null for the caller's words. */
  agentTurn: AgentTurnRecord | null;
  createdAt: string;
}

export type NewTranscriptSegment = Omit<TranscriptSegmentEntity, "id" | "sequence" | "agentTurn"> & { agentTurn?: AgentTurnRecord | null };

/** Who read a transcript (never what they read). */
export interface TranscriptAccessEntry {
  callId: string;
  actorId: string;
  actorRoles: readonly string[];
  requestId: string | null;
  accessedAt: string;
}

export interface TranscriptRepositoryOptions {
  /** TRANSCRIPT_RETENTION_DAYS in ms: `deleteExpired` removes segments older than this. */
  retentionMs: number;
  /** Injected clock (ms since epoch), so tests move time by hand. */
  now?: () => number;
}

/**
 * Data-access contract (tests/contracts/transcript-repository.contract.ts).
 * - append: the next sequence of that call, atomically (parallel appends get 1…n, no gaps, no
 *   duplicates). `undefined` = unknown call.
 * - findAfter: oldest first, sequence > afterSequence, at most `limit`.
 * - deleteExpired (retention): segments whose createdAt is older than now − retention, at most `limit`.
 * - logAccess / findAccess: the append-only read audit (no text), oldest first.
 */
export interface TranscriptRepository extends ExpiringStore {
  append(input: NewTranscriptSegment): Promise<TranscriptSegmentEntity | undefined>;
  findAfter(callId: string, afterSequence: number, limit: number): Promise<TranscriptSegmentEntity[]>;
  logAccess(entry: TranscriptAccessEntry): Promise<void>;
  findAccess(callId: string): Promise<TranscriptAccessEntry[]>;
}

/** Development/test twin of SqlServerTranscriptRepository. */
export class InMemoryTranscriptRepository implements TranscriptRepository {
  private readonly calls: Pick<CallRepository, "findById">;
  private readonly retentionMs: number;
  private readonly now: () => number;
  private readonly segments = new Map<string, TranscriptSegmentEntity[]>();
  private readonly counters = new Map<string, number>();
  private readonly access: TranscriptAccessEntry[] = [];

  constructor(calls: Pick<CallRepository, "findById">, options: TranscriptRepositoryOptions) {
    this.calls = calls;
    this.retentionMs = options.retentionMs;
    this.now = options.now ?? Date.now;
  }

  async append(input: NewTranscriptSegment): Promise<TranscriptSegmentEntity | undefined> {
    const call = await this.calls.findById(input.callId);
    if (call === undefined) return undefined;
    // No await between reading and writing the counter: two appends can't get the same number.
    const sequence = (this.counters.get(call.id) ?? 0) + 1;
    this.counters.set(call.id, sequence);
    const segment: TranscriptSegmentEntity = { ...input, agentTurn: input.agentTurn ?? null, callId: call.id, id: randomUUID(), sequence };
    const list = this.segments.get(call.id) ?? [];
    list.push(segment);
    this.segments.set(call.id, list);
    return structuredClone(segment);
  }

  async findAfter(callId: string, afterSequence: number, limit: number): Promise<TranscriptSegmentEntity[]> {
    const list = this.segments.get(callId.toLowerCase()) ?? [];
    return structuredClone(list.filter((segment) => segment.sequence > afterSequence).slice(0, limit));
  }

  async deleteExpired(limit: number): Promise<number> {
    const cutoff = this.now() - this.retentionMs;
    let deleted = 0;
    for (const [callId, list] of this.segments) {
      const kept: TranscriptSegmentEntity[] = [];
      for (const segment of list) {
        if (deleted < limit && Date.parse(segment.createdAt) < cutoff) deleted += 1;
        else kept.push(segment);
      }
      this.segments.set(callId, kept);
    }
    return deleted;
  }

  async logAccess(entry: TranscriptAccessEntry): Promise<void> {
    this.access.push({ ...structuredClone(entry), callId: entry.callId.toLowerCase() });
  }

  async findAccess(callId: string): Promise<TranscriptAccessEntry[]> {
    return structuredClone(this.access.filter((entry) => entry.callId === callId.toLowerCase()));
  }
}
