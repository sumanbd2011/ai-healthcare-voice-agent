import { createDeadline, isTimeoutError } from "../../utils/async.js";
import { logger } from "../../utils/logger.js";
import type { Conversation } from "./conversation.js";
import { LlmError, type LlmErrorCode, type LlmProvider, type LlmToolCall, type LlmUsage } from "./llm/llm.types.js";
import { ToolRegistry, type ToolFailure } from "./tools/tool-registry.js";

/** Said when a turn cannot be completed (provider down, too slow, a tool loop): never silence. */
export const FALLBACK_REPLY = "Sorry, I'm having trouble right now. Please stay on the line and a member of staff will help you.";

/** Results recorded for tool calls of a cancelled turn: never run, or stopped while running (it may not have finished). */
const TOOL_NOT_RUN = JSON.stringify({ error: "not_run", message: "Cancelled before it ran." });
const TOOL_CANCELLED = JSON.stringify({ error: "cancelled", message: "Cancelled while it ran; it may not have finished." });

export const TURN_OUTCOMES = ["answered", "length", "tool-limit", "failed", "aborted", "blocked"] as const;
export type TurnOutcome = (typeof TURN_OUTCOMES)[number];

/** A tool call as it may be logged and shown: never its arguments or result (PHI). */
export interface ToolCallRecord {
  name: string;
  ok: boolean;
  failure: ToolFailure | null;
  /** A refusal's code (e.g. "slot_unavailable"): fixed text, safe to log. */
  code: string | null;
  durationMs: number;
  /** Length of the result sent back to the model: the next request must read it (a latency lever, 6.5). */
  resultChars: number;
}

export interface TurnResult {
  /**
   * answered = the model replied; length = it replied but hit maxOutputTokens; tool-limit = it kept
   * calling tools (fallback said); failed = provider error or time limit (fallback said);
   * aborted = cancelled by the caller of `respond` (barge-in, hang-up): nothing more is said;
   * blocked = the output guard stopped a sentence (its replacement was said instead).
   */
  outcome: TurnOutcome;
  /** The output guard's code when blocked (e.g. "medical-advice"), else null. */
  guardrail: string | null;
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
  /**
   * Checks every sentence BEFORE it is said (text then goes out a sentence at a time, which is what
   * text-to-speech needs anyway). A hit ends the turn: the replacement is said instead, the model's
   * stream is closed, and the history keeps only what was really said.
   */
  outputGuard?: OutputGuard;
}

export interface GuardHit {
  /** Fixed, loggable code, e.g. "medical-advice". */
  code: string;
  /** Fixed text said instead. */
  replacement: string;
}

export type OutputGuard = (sentence: string) => GuardHit | null;

/** A sentence ends at . ! or ? followed by a space, except after a title ("Dr. Rivera"). */
const SENTENCE_END = /[.!?]+["')\]]*\s+/g;
const TITLE_BEFORE = /(?:^|\s)(?:Dr|Mr|Mrs|Ms|Mx|St|No|Prof)$/;

/** Index just after the first complete sentence in `text`, or -1. */
function sentenceEnd(text: string): number {
  for (const match of text.matchAll(SENTENCE_END)) {
    if (TITLE_BEFORE.test(text.slice(0, match.index)) && match[0].startsWith(".") && match[0].trim() === ".") continue;
    return match.index + match[0].length;
  }
  return -1;
}

class OutputBlocked extends Error {
  readonly hit: GuardHit;

  constructor(hit: GuardHit) {
    super(hit.code);
    this.hit = hit;
  }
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
  private readonly outputGuard: OutputGuard | undefined;

  constructor({ provider, tools = new ToolRegistry(), language, maxOutputTokens, maxToolRounds, turnTimeoutMs, now = () => performance.now(), outputGuard }: ConversationEngineOptions) {
    this.provider = provider;
    this.tools = tools;
    this.language = language;
    this.maxOutputTokens = maxOutputTokens;
    this.maxToolRounds = maxToolRounds;
    this.turnTimeoutMs = turnTimeoutMs;
    this.now = now;
    this.outputGuard = outputGuard;
  }

  /**
   * Warms the provider for this conversation: one request with the system prompt and the tool
   * definitions, answered with a single token and thrown away. A local model is loaded and its prompt
   * cache then holds the long fixed prefix every call shares (measured at 6.4: the first request of a
   * cold qwen3:4b took 99 s, the same request warm 2.4 s). Nothing is added to the conversation.
   * Returns the time it took (ms). Errors are thrown as they are (the caller decides).
   */
  async prefill(conversation: Conversation, signal?: AbortSignal): Promise<number> {
    const startedAt = this.now();
    const [system] = conversation.messages;
    const stream = this.provider.stream({
      messages: system === undefined ? [] : [system],
      tools: this.tools.definitions,
      language: this.language,
      maxOutputTokens: 1,
      ...(signal === undefined ? {} : { signal }),
    });
    for await (const event of stream) {
      if (event.type === "done") break;
    }
    return Math.round(this.now() - startedAt);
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
    /** Model text not yet said: with an output guard, the unfinished sentence. */
    let pending = "";
    const guard = this.outputGuard;
    const speak = (sentence: string) => {
      const hit = guard?.(sentence.trim()) ?? null;
      if (hit !== null) throw new OutputBlocked(hit);
      say(sentence);
    };
    const receive = (piece: string) => {
      if (guard === undefined) return say(piece);
      pending += piece;
      for (let end = sentenceEnd(pending); end > 0; end = sentenceEnd(pending)) {
        const sentence = pending.slice(0, end);
        pending = pending.slice(end);
        speak(sentence);
      }
    };
    const flush = () => {
      const rest = pending;
      pending = "";
      if (rest.trim() !== "") speak(rest);
    };
    const finish = (outcome: TurnOutcome, errorCode: LlmErrorCode | null, guardrail: string | null = null): TurnResult => {
      const result: TurnResult = { outcome, guardrail, text: said.trim(), errorCode, rounds, toolCalls, usage, firstTextMs, totalMs: Math.round(this.now() - startedAt) };
      logger.info("Conversation turn finished", {
        callId: conversation.callId,
        provider: this.provider.name,
        promptVersion: conversation.promptVersion,
        outcome,
        errorCode,
        guardrail,
        rounds,
        tools: toolCalls.map((call) => (call.ok ? call.name : `${call.name}:${call.code ?? call.failure ?? "failed"}`)),
        toolResultChars: toolCalls.reduce((sum, call) => sum + call.resultChars, 0),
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
        pending = "";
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
          if (event.type === "text") receive(event.text);
          else if (event.type === "tool-call") calls.push(event.call);
          else {
            finishReason = event.finishReason;
            usage.inputTokens += event.usage.inputTokens;
            usage.outputTokens += event.usage.outputTokens;
          }
        }
        if (finishReason === null) throw new LlmError("bad-response"); // the stream ended without `done`
        flush();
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
        for (const [index, call] of calls.entries()) {
          // Cancelled (time limit, hang-up, barge-in): run nothing more, but give every call of this
          // round a result: an assistant tool call without one makes OpenAI refuse the whole history.
          if (deadline.signal.aborted) {
            for (const skipped of calls.slice(index)) conversation.addToolResult(skipped, TOOL_NOT_RUN);
            throw deadline.signal.reason;
          }
          const toolStartedAt = this.now();
          let outcome;
          try {
            outcome = await this.tools.run(call, { callId: conversation.callId, signal: deadline.signal });
          } catch (error) {
            conversation.addToolResult(call, TOOL_CANCELLED);
            for (const skipped of calls.slice(index + 1)) conversation.addToolResult(skipped, TOOL_NOT_RUN);
            throw error;
          }
          toolCalls.push({
            // The model may name a tool that does not exist: never log or store its free text.
            name: this.tools.has(call.name) ? call.name : "unknown",
            ok: outcome.ok,
            failure: outcome.ok ? null : outcome.failure,
            code: !outcome.ok && outcome.failure === "refused" ? outcome.code : null,
            durationMs: Math.round(this.now() - toolStartedAt),
            resultChars: outcome.content.length,
          });
          conversation.addToolResult(call, outcome.content);
        }
        if (deadline.signal.aborted) throw deadline.signal.reason;
      }
    } catch (error) {
      if (error instanceof OutputBlocked) {
        // Leaving the for-await closed the model's stream. Its calls of this round were never recorded.
        newSegment = true;
        say(error.hit.replacement);
        conversation.addAssistant(roundText.trim());
        return finish("blocked", null, error.hit.code);
      }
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
