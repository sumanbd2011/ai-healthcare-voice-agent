import { delay, isAbortError, isTimeoutError } from "../../../utils/async.js";
import { LLM_PROVIDER_LANGUAGES } from "./llm.constants.js";
import { LlmError, type LlmErrorCode, type LlmEvent, type LlmFinishReason, type LlmProvider, type LlmRequest } from "./llm.types.js";

/** One scripted model answer. */
export interface SimulatedReply {
  text?: string;
  toolCalls?: readonly { name: string; arguments: unknown }[];
  /** Default: "tool-calls" when there are tool calls, else "stop" ("length" when cut at maxOutputTokens). */
  finishReason?: LlmFinishReason;
  /** Fail this request with this code instead (after the first-text delay). */
  error?: LlmErrorCode;
}

/** Replies in order (one per request), or a function of the request (e.g. keyword rules). */
export type SimulatedLlmScript = readonly SimulatedReply[] | ((request: LlmRequest) => SimulatedReply);

export interface SimulatedLlmOptions {
  /** Default: `receptionistRules`. */
  script?: SimulatedLlmScript;
  /** Wait before the first event ("time to first token"); default 0. */
  firstTextMs?: number;
  /** Wait between text pieces; default 0. */
  chunkMs?: number;
  /** Words per text piece; default 2. */
  wordsPerChunk?: number;
}

/** The usual rough rule for English: about 4 characters per token. Good enough for budgets and figures. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

const EMERGENCY = /\b(emergency|chest pain|can'?t breathe|cannot breathe|bleeding|unconscious|overdose)\b/;

/**
 * The development default: a few deterministic keyword rules over the caller's last sentence, so a
 * local voice test has something receptionist-like to say before a real model is plugged in.
 * Not a guardrail: the real safety rules come with 6.3.
 */
export function receptionistRules(request: LlmRequest): SimulatedReply {
  const last = [...request.messages].reverse().find((message) => message.role === "user");
  if (last === undefined) return { text: "Hello, thank you for calling. How can I help you today?" };
  const said = last.content.toLowerCase();
  if (EMERGENCY.test(said)) return { text: "If this is an emergency, please hang up and call 999 now." };
  if (/\b(cancel|reschedule|change)\b/.test(said)) {
    return { text: "I can help with an existing appointment. May I have your full name and date of birth, please?" };
  }
  if (/\b(book|appointment|see a doctor|see the doctor)\b/.test(said)) {
    return { text: "I can help you book an appointment. May I have your full name and date of birth, please?" };
  }
  if (/\b(bye|goodbye|thank you|thanks)\b/.test(said)) return { text: "You're welcome. Goodbye!" };
  return { text: "Sorry, I can help with appointments at the clinic. Could you tell me what you need?" };
}

function abortCode(signal: AbortSignal): LlmErrorCode {
  return isTimeoutError(signal.reason) ? "timeout" : "aborted";
}

async function wait(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted === true) throw new LlmError(abortCode(signal));
  if (ms <= 0) return;
  try {
    await delay(ms, signal);
  } catch (error) {
    // delay() rejects with an AbortError when the signal fires: report it the LLM way.
    if (signal !== undefined && isAbortError(error)) throw new LlmError(abortCode(signal));
    throw error;
  }
}

/**
 * A deterministic stand-in for a chat model: streams the scripted text in small pieces (with the
 * configured timings, so latency code can be tested with fake time), then the scripted tool calls,
 * then `done` with estimated token usage. Respects maxOutputTokens and the abort signal.
 */
export function createSimulatedLlmProvider({ script = receptionistRules, firstTextMs = 0, chunkMs = 0, wordsPerChunk = 2 }: SimulatedLlmOptions = {}): LlmProvider {
  let requests = 0;
  let toolCallIds = 0;

  const replyFor = (request: LlmRequest): SimulatedReply => {
    requests += 1;
    if (typeof script === "function") return script(request);
    const reply = script[requests - 1];
    if (reply === undefined) throw new Error(`The simulated LLM script has no reply for request ${String(requests)}`);
    return reply;
  };

  return {
    name: "simulated",
    languages: LLM_PROVIDER_LANGUAGES.simulated,
    async *stream(request: LlmRequest): AsyncGenerator<LlmEvent> {
      const reply = replyFor(request);
      const { signal } = request;
      await wait(firstTextMs, signal);
      if (reply.error !== undefined) throw new LlmError(reply.error);

      let text = (reply.text ?? "").trim();
      const cut = text.length > request.maxOutputTokens * 4;
      if (cut) text = text.slice(0, request.maxOutputTokens * 4);
      const words = text.match(/\S+\s*/g) ?? [];
      for (let index = 0; index < words.length; index += wordsPerChunk) {
        if (index > 0) await wait(chunkMs, signal);
        else if (signal?.aborted === true) throw new LlmError(abortCode(signal));
        yield { type: "text", text: words.slice(index, index + wordsPerChunk).join("") };
      }

      const calls = cut ? [] : (reply.toolCalls ?? []);
      for (const call of calls) {
        toolCallIds += 1;
        yield { type: "tool-call", call: { id: `call_${String(toolCallIds)}`, name: call.name, arguments: call.arguments } };
      }
      const prompt = request.messages.map((message) => message.content).join("\n");
      yield {
        type: "done",
        finishReason: cut ? "length" : (reply.finishReason ?? (calls.length > 0 ? "tool-calls" : "stop")),
        usage: { inputTokens: estimateTokens(prompt), outputTokens: estimateTokens(text) + calls.length * 10 },
      };
    },
  };
}
