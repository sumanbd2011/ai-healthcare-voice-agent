import type { LlmProviderName } from "./llm.constants.js";

/**
 * The LLM contract every provider implements (simulated now; Ollama in 6.4, OpenAI in 6.5).
 * Chat messages in, a STREAM of events out: pieces of the reply as they are generated (so speech
 * can start before the whole answer exists, Phase 7), tool calls, then one `done`.
 * Message text is PHI (the caller's words, patient details from tools): never logged.
 */

/** A tool call the model asked for. `arguments` is untrusted: the tool registry validates it. */
export interface LlmToolCall {
  /** Unique within the conversation; the tool's result message points back to it. */
  id: string;
  name: string;
  arguments: unknown;
}

export interface LlmSystemMessage {
  role: "system";
  content: string;
}

/** What the caller said (a final transcript). */
export interface LlmUserMessage {
  role: "user";
  content: string;
}

/** The agent's reply: text, tool calls, or both. */
export interface LlmAssistantMessage {
  role: "assistant";
  content: string;
  toolCalls: readonly LlmToolCall[];
}

/** A tool's result (JSON text), answering one tool call. */
export interface LlmToolMessage {
  role: "tool";
  toolCallId: string;
  name: string;
  content: string;
}

export type LlmMessage = LlmSystemMessage | LlmUserMessage | LlmAssistantMessage | LlmToolMessage;

/** A tool the model may call: `parameters` is a JSON Schema object (generated from Zod). */
export interface LlmToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LlmRequest {
  messages: readonly LlmMessage[];
  tools: readonly LlmToolDefinition[];
  /** BCP 47; one the provider lists in `languages`. */
  language: string;
  /** Upper bound on generated tokens for this request. */
  maxOutputTokens: number;
  /** Aborted: barge-in, hang-up or the turn's time limit. The stream then ends with an `aborted`/`timeout` LlmError. */
  signal?: AbortSignal;
}

export const LLM_FINISH_REASONS = ["stop", "tool-calls", "length"] as const;
export type LlmFinishReason = (typeof LLM_FINISH_REASONS)[number];

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
}

/** A piece of the reply text, in order (pieces joined = the reply). */
export interface LlmTextEvent {
  type: "text";
  text: string;
}

export interface LlmToolCallEvent {
  type: "tool-call";
  call: LlmToolCall;
}

/** Always the last event of a successful stream. */
export interface LlmDoneEvent {
  type: "done";
  finishReason: LlmFinishReason;
  usage: LlmUsage;
}

export type LlmEvent = LlmTextEvent | LlmToolCallEvent | LlmDoneEvent;

export const LLM_ERROR_CODES = ["provider-unavailable", "provider-rejected", "timeout", "aborted", "bad-response"] as const;
export type LlmErrorCode = (typeof LLM_ERROR_CODES)[number];

/** How a stream fails. Never carries the provider's own message (it may echo the conversation). */
export class LlmError extends Error {
  override readonly name = "LlmError";
  readonly code: LlmErrorCode;
  /** Fixed text written by us (e.g. "HTTP_404", "MODEL_MISSING"), never the provider's message. */
  readonly detail: string | null;

  constructor(code: LlmErrorCode, detail: string | null = null) {
    super(`LLM request failed: ${code}${detail === null ? "" : ` (${detail})`}`);
    this.code = code;
    this.detail = detail;
  }
}

export interface LlmProvider {
  readonly name: Exclude<LlmProviderName, "none">;
  readonly languages: readonly string[];
  /** One model call. Iterate it to the end (or abort the request's signal); it throws LlmError on failure. */
  stream(request: LlmRequest): AsyncIterable<LlmEvent>;
}
