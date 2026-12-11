import { DatabaseQueryError } from "../../../infrastructure/database/database-errors.js";
import type { AuthenticatedUser } from "../../../interfaces/auth.interface.js";
import { AppError } from "../../../utils/app-error.js";
import { logger } from "../../../utils/logger.js";
import { getRequestContext } from "../../../utils/request-context.js";
import type { SttEvent } from "../../speech/stt/stt.types.js";
import type { CallRepository } from "../call.repository.js";
import { endsWithDigits, redactCardsAcross, redactTranscript, startsWithDigits, type TranscriptRedactionMode } from "./transcript-redaction.js";
import type { AgentTurnRecord } from "./agent-turn.js";
import { TRANSCRIPT_TEXT_MAX, type NewTranscriptSegment, type TranscriptRepository, type TranscriptSpeaker } from "./transcript.repository.js";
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

/**
 * How long a final that ends in digits waits for the next one (step 6.3): people pause about a
 * second between the groups of a card number, and a local STT final comes ~2 s after speech ends.
 */
export const CARD_HOLD_MS = 4000;
/** At most this many finals in one held run (a 19-digit card read two digits at a time is 10). */
export const MAX_HELD_FINALS = 10;

interface HeldFinal {
  event: Extract<SttEvent, { type: "transcript" }>;
  speaker: TranscriptSpeaker;
  /** Already redacted on its own (`redactTranscript`), not cut yet. */
  text: string;
  redactions: number;
  createdAt: string;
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

/** An agent segment ready to write (the call id is added by the write chain). */
type AgentSegment = Omit<NewTranscriptSegment, "callId">;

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
  /**
   * Finals ending in digits, held back per call until the next final shows whether a card number
   * goes on; with them, the agent replies said meanwhile (stored after the run, never between its parts).
   */
  private readonly held = new Map<string, { finals: HeldFinal[]; agentReplies: AgentSegment[]; timer: ReturnType<typeof setTimeout> }>();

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
    if (!event.isFinal) {
      // Whole milliseconds, like the stored finals (the API documents integers).
      const startMs = Math.max(0, Math.round(event.startMs));
      const text = cutText(redacted.text, TRANSCRIPT_TEXT_MAX);
      this.publish(callId, {
        event: "transcript.interim",
        interim: { callId, segment: event.segment, speaker, text, startMs, endMs: Math.max(startMs, Math.round(event.endMs)) },
      });
      return;
    }
    const final: HeldFinal = { event, speaker, text: redacted.text, redactions: redacted.redactions, createdAt: this.now().toISOString() };
    // A card number read in groups spreads over several finals: a final ending in digits waits for
    // the next one; the run is redacted as a whole (redactCardsAcross) and only then stored.
    const run = this.held.get(callId);
    const continues =
      run !== undefined && run.finals.length < MAX_HELD_FINALS && run.finals[0]?.speaker === speaker && startsWithDigits(final.text);
    if (run !== undefined && !continues) this.release(callId);
    const finals = continues ? [...run.finals, final] : [final];
    const agentReplies = continues ? run.agentReplies : [];
    if (run !== undefined) clearTimeout(run.timer);
    if (endsWithDigits(final.text)) {
      const timer = setTimeout(() => this.release(callId), CARD_HOLD_MS);
      timer.unref?.();
      this.held.set(callId, { finals, agentReplies, timer });
      return;
    }
    this.held.delete(callId);
    this.store(callId, finals);
    for (const reply of agentReplies) this.enqueueWrite(callId, reply);
  }

  /** Stores a held run now (its time is up, a non-continuing final came, or the call is settling). */
  private release(callId: string): void {
    const run = this.held.get(callId);
    if (run === undefined) return;
    clearTimeout(run.timer);
    this.held.delete(callId);
    this.store(callId, run.finals);
    for (const reply of run.agentReplies) this.enqueueWrite(callId, reply);
  }

  /**
   * The voice agent's reply (step 6.6): redacted like the caller's words (the agent may repeat
   * digits), stored as an AGENT segment with how it came about, in the same per-call write chain.
   * While a caller run is held for a card number, the reply waits behind it: the agent answers
   * every final, so storing the run at once would split a card number read in groups around the
   * reply and store it unredacted. (The reply then follows the whole run, a small reordering.)
   * `atMs` = where in the call the reply belongs. Never throws.
   */
  recordAgentReply(callId: string, reply: { text: string; atMs: number; turn: AgentTurnRecord }): void {
    if (reply.text.trim() === "") return;
    const redacted = redactTranscript(reply.text.slice(0, 2 * TRANSCRIPT_TEXT_MAX), this.redaction, { interim: false });
    const atMs = Math.max(0, Math.round(reply.atMs));
    const segment: AgentSegment = {
      speaker: "agent",
      text: cutText(redacted.text, TRANSCRIPT_TEXT_MAX),
      startMs: atMs,
      endMs: atMs,
      confidence: null,
      redactions: redacted.redactions,
      agentTurn: reply.turn,
      createdAt: this.now().toISOString(),
    };
    const run = this.held.get(callId);
    if (run !== undefined) run.agentReplies.push(segment);
    else this.enqueueWrite(callId, segment);
  }

  /** Redacts card numbers across the run, then queues one write per final (in order). */
  private store(callId: string, finals: readonly HeldFinal[]): void {
    const across = redactCardsAcross(finals.map((final) => final.text));
    finals.forEach(({ event, speaker, createdAt, redactions }, index) => {
      const extra = across[index] ?? { text: finals[index]?.text ?? "", redactions: 0 };
      this.enqueueWrite(callId, {
        speaker,
        text: cutText(extra.text, TRANSCRIPT_TEXT_MAX),
        startMs: Math.max(0, Math.round(event.startMs)),
        endMs: Math.max(0, Math.round(event.startMs), Math.round(event.endMs)),
        confidence: event.confidence,
        redactions: redactions + extra.redactions,
        createdAt,
      });
    });
  }

  private enqueueWrite(callId: string, input: Omit<NewTranscriptSegment, "callId">): void {
    const previous = this.writes.get(callId) ?? Promise.resolve();
    const write = previous.then(async () => {
      try {
        const segment = await this.repository.append({ callId, ...input });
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
    // Held finals are stored now: the call (or the server) is ending, nothing more will follow.
    if (callId !== undefined) {
      this.release(callId);
      await this.writes.get(callId);
      return;
    }
    for (const id of [...this.held.keys()]) this.release(id);
    await Promise.all([...this.writes.values()]);
  }
}
