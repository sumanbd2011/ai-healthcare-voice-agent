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

  /** The STT listener for one call's events (the caller's side: speaker "caller"). Never throws. */
  handleSttEvent(callId: string, event: SttEvent, speaker: TranscriptSpeaker = "caller"): void {
    if (event.type !== "transcript") return;
    const { text, redactions } = redactTranscript(event.text.slice(0, TRANSCRIPT_TEXT_MAX), this.redaction, { interim: !event.isFinal });
    if (!event.isFinal) {
      this.publish(callId, {
        event: "transcript.interim",
        interim: { callId, segment: event.segment, speaker, text, startMs: event.startMs, endMs: event.endMs },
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

  /** Resolves when every pending write has finished (tests; shutdown before the pool closes). */
  async settle(): Promise<void> {
    await Promise.all([...this.writes.values()]);
  }
}
