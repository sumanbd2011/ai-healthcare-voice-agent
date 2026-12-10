import { createDeadline, isTimeoutError } from "../../utils/async.js";
import { logger } from "../../utils/logger.js";
import type { Conversation } from "./conversation.js";
import { LlmError, type LlmErrorCode, type LlmProvider, type LlmToolCall, type LlmUsage } from "./llm/llm.types.js";
import { ToolRegistry, type ToolFailure } from "./tools/tool-registry.js";

/** Said when a turn cannot be completed (provider down, too slow, a tool loop): never silence. */
export const FALLBACK_REPLY = "Sorry, I'm having trouble right now. Please stay on the line and a member of staff will help you.";

export const TURN_OUTCOMES = ["answered", "length", "tool-limit", "failed", "aborted"] as const;
export type TurnOutcome = (typeof TURN_OUTCOMES)[number];

/** A tool call as it may be logged and shown: never its arguments or result (PHI). */
export interface ToolCallRecord {
  name: string;
  ok: boolean;
  failure: ToolFailure | null;
  /** A refusal's code (e.g. "slot_unavailable"): fixed text, safe to log. */
  code: string | null;
  durationMs: number;
}

export interface TurnResult {
  /**
   * answered = the model replied; length = it replied but hit maxOutputTokens; tool-limit = it kept
   * calling tools (fallback said); failed = provider error or time limit (fallback said);
   * aborted = cancelled by the caller of `respond` (barge-in, hang-up): nothing more is said.
   */
  outcome: TurnOutcome;
  /** Everything said this turn, in order (what `onText` received, joined). */
  text: string;
  errorCode: LlmErrorCode | null;
  /** Model requests made (1 + one per tool round). */
  rounds: number;
  toolCalls: ToolCallRecord[];
  usage: LlmUsage;
  /** From the start of the turn to the first piece of text (what the caller waits for); null = none. */
  firstTextMs: number | null;
  totalMs: number;
}

export interface ConversationEngineOptions {
  provider: LlmProvider;
  tools?: ToolRegistry;
  language: string;
  maxOutputTokens: number;
  /** Rounds of tool calls allowed per turn before giving up with the fallback. */
  maxToolRounds: number;
  /** The whole turn (every model request and tool call) must finish within this. */
  turnTimeoutMs: number;
  /** Clock in ms for the timings (performance.now by default). */
  now?: () => number;
}

export interface RespondOptions {
  /** Cancels the turn (barge-in, hang-up): outcome "aborted". */
  signal?: AbortSignal;
  /** Each piece of text as soon as it exists, in order (Phase 7 speaks them). */
  onText?: (piece: string) => void;
}

/**
 * Runs one turn of a conversation: the caller's words in, the agent's reply out (streamed through
 * `onText`). The model may call tools; they run in the order asked (one may depend on another, e.g.
 * verify identity, then book), their results go back to the model, and it is asked again, at most
 * `maxToolRounds` times. Every failure ends in a spoken fallback, never in silence. Logs carry
 * counts, names and timings only: the conversation text, tool arguments and results are PHI.
 */
export class ConversationEngine {
  private readonly provider: LlmProvider;
  private readonly tools: ToolRegistry;
  private readonly language: string;
  private readonly maxOutputTokens: number;
  private readonly maxToolRounds: number;
  private readonly turnTimeoutMs: number;
  private readonly now: () => number;

  constructor({ provider, tools = new ToolRegistry(), language, maxOutputTokens, maxToolRounds, turnTimeoutMs, now = () => performance.now() }: ConversationEngineOptions) {
    this.provider = provider;
    this.tools = tools;
    this.language = language;
    this.maxOutputTokens = maxOutputTokens;
    this.maxToolRounds = maxToolRounds;
    this.turnTimeoutMs = turnTimeoutMs;
    this.now = now;
  }

  /** `userText` null = the agent speaks first (the greeting when the call is answered). */
  async respond(conversation: Conversation, userText: string | null, { signal, onText }: RespondOptions = {}): Promise<TurnResult> {
    const startedAt = this.now();
    if (userText !== null) conversation.addUser(userText);
    const deadline = createDeadline(this.turnTimeoutMs, signal === undefined ? {} : { signal });
    const usage: LlmUsage = { inputTokens: 0, outputTokens: 0 };
    const toolCalls: ToolCallRecord[] = [];
    let said = "";
    let firstTextMs: number | null = null;
    let rounds = 0;
    /** The current round's text, not yet in the conversation (kept if the round fails half-way). */
    let roundText = "";
    /** The next piece starts a new round (or the fallback): separate it from what was already said. */
    let newSegment = true;

    const say = (piece: string) => {
      if (piece === "") return;
      firstTextMs ??= Math.round(this.now() - startedAt);
      const spaced = newSegment && said !== "" && !/\s$/.test(said) ? ` ${piece}` : piece;
      newSegment = false;
      said += spaced;
      roundText += spaced;
      onText?.(spaced);
    };
    const finish = (outcome: TurnOutcome, errorCode: LlmErrorCode | null): TurnResult => {
      const result: TurnResult = { outcome, text: said.trim(), errorCode, rounds, toolCalls, usage, firstTextMs, totalMs: Math.round(this.now() - startedAt) };
      logger.info("Conversation turn finished", {
        callId: conversation.callId,
        provider: this.provider.name,
        promptVersion: conversation.promptVersion,
        outcome,
        errorCode,
        rounds,
        tools: toolCalls.map((call) => (call.ok ? call.name : `${call.name}:${call.code ?? call.failure ?? "failed"}`)),
        // Not "...Tokens": the logger redacts every key that contains "token".
        usageInput: usage.inputTokens,
        usageOutput: usage.outputTokens,
        firstTextMs,
        totalMs: result.totalMs,
      });
      return result;
    };
    const fallback = (outcome: TurnOutcome, errorCode: LlmErrorCode | null): TurnResult => {
      newSegment = true;
      say(FALLBACK_REPLY);
      conversation.addAssistant(roundText.trim());
      return finish(outcome, errorCode);
    };

    try {
      for (let toolRounds = 0; ; toolRounds += 1) {
        rounds += 1;
        roundText = "";
        newSegment = true;
        const calls: LlmToolCall[] = [];
        let finishReason: string | null = null;
        for await (const event of this.provider.stream({
          messages: conversation.messages,
          tools: this.tools.definitions,
          language: this.language,
          maxOutputTokens: this.maxOutputTokens,
          signal: deadline.signal,
        })) {
          if (event.type === "text") say(event.text);
          else if (event.type === "tool-call") calls.push(event.call);
          else {
            finishReason = event.finishReason;
            usage.inputTokens += event.usage.inputTokens;
            usage.outputTokens += event.usage.outputTokens;
          }
        }
        if (finishReason === null) throw new LlmError("bad-response"); // the stream ended without `done`
        if (calls.length === 0) {
          if (roundText.trim() === "" && said.trim() === "") throw new LlmError("bad-response"); // nothing to say
          conversation.addAssistant(roundText.trim());
          return finish(finishReason === "length" ? "length" : "answered", null);
        }
        // Still calling tools after the allowed rounds: a loop. Its calls are not run (the history
        // keeps only its text, so no call is left without a result).
        if (toolRounds >= this.maxToolRounds) return fallback("tool-limit", null);

        conversation.addAssistant(roundText.trim(), calls);
        roundText = "";
        for (const call of calls) {
          const toolStartedAt = this.now();
          const outcome = await this.tools.run(call, { callId: conversation.callId, signal: deadline.signal });
          toolCalls.push({
            name: call.name,
            ok: outcome.ok,
            failure: outcome.ok ? null : outcome.failure,
            code: !outcome.ok && outcome.failure === "refused" ? outcome.code : null,
            durationMs: Math.round(this.now() - toolStartedAt),
          });
          conversation.addToolResult(call, outcome.content);
        }
        if (deadline.signal.aborted) throw deadline.signal.reason;
      }
    } catch (error) {
      if (signal?.aborted === true) {
        // Cancelled from outside: keep what was already said (the caller heard it), say nothing more.
        if (roundText.trim() !== "") conversation.addAssistant(roundText.trim());
        return finish("aborted", "aborted");
      }
      if (deadline.signal.aborted && isTimeoutError(deadline.signal.reason)) return fallback("failed", "timeout");
      if (error instanceof LlmError) return fallback("failed", error.code);
      logger.error("Conversation turn failed unexpectedly", { callId: conversation.callId, error: error instanceof Error ? error.name : "unknown" });
      return fallback("failed", "bad-response");
    } finally {
      deadline.dispose();
    }
  }
}
