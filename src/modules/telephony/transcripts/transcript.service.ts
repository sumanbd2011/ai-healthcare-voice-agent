import { DatabaseQueryError } from "../../../infrastructure/database/database-errors.js";
import type { AuthenticatedUser } from "../../../interfaces/auth.interface.js";
import { AppError } from "../../../utils/app-error.js";
import { logger } from "../../../utils/logger.js";
import { getRequestContext } from "../../../utils/request-context.js";
import type { SttEvent } from "../../speech/stt/stt.types.js";
import type { CallRepository } from "../call.repository.js";
import { redactTranscript, type TranscriptRedactionMode } from "./transcript-redaction.js";
import { TRANSCRIPT_TEXT_MAX, type TranscriptRepository, type TranscriptSpeaker } from "./transcript.repository.js";
import {
  toTranscriptSegmentResponse,
  type TranscriptInterimDto,
  type TranscriptQueryDto,
  type TranscriptResponseDto,
  type TranscriptSegmentResponseDto,
} from "./transcript.schemas.js";

/**
 * At most `max` UTF-16 units, never ending in half a surrogate pair. Applied AFTER redaction:
 * markers are longer than what they hide ("1234" → "[number]"), and the column holds 4000.
 */
function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/** What the live channel carries (`calls.transcript.<callId>`), droppable: clients re-read the REST page after subscribing. */
export type TranscriptLiveMessage =
  | { event: "transcript.interim"; interim: TranscriptInterimDto }
  | { event: "transcript.segment"; callId: string; segment: TranscriptSegmentResponseDto };

export interface TranscriptServiceOptions {
  repository: TranscriptRepository;
  calls: Pick<CallRepository, "findById">;
  /** Sends a live message to the call's transcript channel (ConnectionManager.broadcast in the app). */
  publish: (callId: string, message: TranscriptLiveMessage) => void;
  redaction: TranscriptRedactionMode;
  retentionDays: number;
  now?: () => Date;
}

/**
 * Call transcripts (step 5.4):
 *  - `handleSttEvent` is the speech-to-text listener: FINAL results are redacted, stored with the
 *    next per-call sequence and broadcast; INTERIM results are redacted and broadcast only (never stored).
 *    Writes for one call are chained, so sequences follow the order the caller spoke in. A failed
 *    write is logged (reason code, never text) and does not affect the call or later segments.
 *  - `read` (staff/admin, checked by the route) records who read which call's transcript BEFORE
 *    returning it: no audit row, no transcript (fail closed).
 */
export class TranscriptService {
  private readonly repository: TranscriptRepository;
  private readonly calls: Pick<CallRepository, "findById">;
  private readonly publish: TranscriptServiceOptions["publish"];
  private readonly redaction: TranscriptRedactionMode;
  private readonly retentionDays: number;
  private readonly now: () => Date;
  /** The last pending write per call (so finals are stored in order). */
  private readonly writes = new Map<string, Promise<void>>();

  constructor(options: TranscriptServiceOptions) {
    this.repository = options.repository;
    this.calls = options.calls;
    this.publish = options.publish;
    this.redaction = options.redaction;
    this.retentionDays = options.retentionDays;
    this.now = options.now ?? (() => new Date());
  }

  async read(callId: string, query: TranscriptQueryDto, actor: AuthenticatedUser): Promise<TranscriptResponseDto> {
    const call = await this.calls.findById(callId);
    if (call === undefined) throw AppError.notFound("Call not found");
    await this.repository.logAccess({
      callId: call.id,
      actorId: actor.id,
      actorRoles: [...actor.roles],
      requestId: getRequestContext()?.requestId ?? null,
      accessedAt: this.now().toISOString(),
    });
    logger.info("Call transcript read", { callId: call.id, actorId: actor.id });
    // One extra row tells us whether another page follows.
    const rows = await this.repository.findAfter(call.id, query.afterSequence, query.limit + 1);
    const items = rows.slice(0, query.limit).map(toTranscriptSegmentResponse);
    return {
      callId: call.id,
      items,
      hasMore: rows.length > query.limit,
      nextAfterSequence: items.at(-1)?.sequence ?? query.afterSequence,
      retentionDays: this.retentionDays,
    };
  }

  /**
   * A staff member subscribes to the call's live transcript channel: the same audit row as a REST
   * read, written BEFORE the subscription (fail closed: no row, no subscription). False = no such call.
   */
  async recordLiveAccess(callId: string, actor: AuthenticatedUser): Promise<boolean> {
    const call = await this.calls.findById(callId);
    if (call === undefined) return false;
    try {
      await this.repository.logAccess({
        callId: call.id,
        actorId: actor.id,
        actorRoles: [...actor.roles],
        requestId: getRequestContext()?.requestId ?? null,
        accessedAt: this.now().toISOString(),
      });
    } catch (error) {
      logger.error("Transcript access not recorded; live subscription refused", {
        callId: call.id,
        reason: error instanceof DatabaseQueryError ? error.code : "UNEXPECTED_ERROR",
      });
      throw AppError.serviceUnavailable("The live transcript is not available right now");
    }
    logger.info("Call transcript followed live", { callId: call.id, actorId: actor.id });
    return true;
  }

  /** The STT listener for one call's events (the caller's side: speaker "caller"). Never throws. */
  handleSttEvent(callId: string, event: SttEvent, speaker: TranscriptSpeaker = "caller"): void {
    if (event.type !== "transcript") return;
    // Bounded work on whatever a provider sends, then the column's limit once the markers are in.
    const redacted = redactTranscript(event.text.slice(0, 2 * TRANSCRIPT_TEXT_MAX), this.redaction, { interim: !event.isFinal });
    const text = cutText(redacted.text, TRANSCRIPT_TEXT_MAX);
    const redactions = redacted.redactions;
    if (!event.isFinal) {
      // Whole milliseconds, like the stored finals (the API documents integers).
      const startMs = Math.max(0, Math.round(event.startMs));
      this.publish(callId, {
        event: "transcript.interim",
        interim: { callId, segment: event.segment, speaker, text, startMs, endMs: Math.max(startMs, Math.round(event.endMs)) },
      });
      return;
    }
    const createdAt = this.now().toISOString();
    const previous = this.writes.get(callId) ?? Promise.resolve();
    const write = previous.then(async () => {
      try {
        const segment = await this.repository.append({
          callId,
          speaker,
          text,
          startMs: Math.max(0, Math.round(event.startMs)),
          endMs: Math.max(0, Math.round(event.startMs), Math.round(event.endMs)),
          confidence: event.confidence,
          redactions,
          createdAt,
        });
        if (segment === undefined) {
          logger.warn("Transcript segment not stored: unknown call", { callId });
          return;
        }
        this.publish(callId, { event: "transcript.segment", callId, segment: toTranscriptSegmentResponse(segment) });
      } catch (error) {
        const reason = error instanceof DatabaseQueryError ? error.code : "UNEXPECTED_ERROR";
        logger.error("Transcript segment not stored", { callId, reason });
      }
    });
    this.writes.set(callId, write);
    void write.finally(() => {
      if (this.writes.get(callId) === write) this.writes.delete(callId);
    });
  }

  /**
   * Resolves when the pending writes have finished: one call's (before its end is recorded), or
   * every call's (tests; shutdown before the pool closes). Never rejects.
   */
  async settle(callId?: string): Promise<void> {
    if (callId !== undefined) {
      await this.writes.get(callId);
      return;
    }
    await Promise.all([...this.writes.values()]);
  }
}
