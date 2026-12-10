import type { LlmAssistantMessage, LlmMessage, LlmToolCall, LlmToolMessage, LlmUserMessage } from "./llm/llm.types.js";
import type { RenderedPrompt } from "./prompts/receptionist.prompt.js";

/**
 * About 2000 tokens of history (4 characters per token). Small on purpose: the local model (6.4)
 * runs with a short context window, and a phone call rarely needs more than the last few exchanges.
 */
export const DEFAULT_MAX_HISTORY_CHARS = 8000;

export interface ConversationOptions {
  callId: string;
  prompt: RenderedPrompt;
  maxHistoryChars?: number;
}

type HistoryMessage = LlmUserMessage | LlmAssistantMessage | LlmToolMessage;

const sizeOf = (message: HistoryMessage): number =>
  message.content.length + (message.role === "assistant" ? message.toolCalls.reduce((sum, call) => sum + call.name.length + JSON.stringify(call.arguments ?? null).length, 0) : 0);

/**
 * One call's conversation with the model: the system prompt (with its version, for traceability)
 * and the history. The history is trimmed from the oldest end in whole EXCHANGES (a caller message
 * and everything the agent did to answer it), so a tool call is never separated from its result
 * and the model never sees an answer without its question. The newest exchange is always kept.
 * Kept in memory only (the text is PHI).
 */
export class Conversation {
  readonly callId: string;
  readonly promptVersion: string;
  private readonly system: LlmMessage;
  private readonly maxHistoryChars: number;
  /** Exchanges, oldest first; each starts with a user message (except a greeting before the caller spoke). */
  private exchanges: HistoryMessage[][] = [];
  private userTurns = 0;

  constructor({ callId, prompt, maxHistoryChars = DEFAULT_MAX_HISTORY_CHARS }: ConversationOptions) {
    this.callId = callId;
    this.promptVersion = prompt.version;
    this.system = { role: "system", content: prompt.text };
    this.maxHistoryChars = maxHistoryChars;
  }

  /** What the model gets: the system prompt, then the (trimmed) history in order. */
  get messages(): readonly LlmMessage[] {
    return [this.system, ...this.exchanges.flat()];
  }

  /** How many times the caller has spoken. */
  get turns(): number {
    return this.userTurns;
  }

  addUser(text: string): void {
    this.userTurns += 1;
    this.exchanges.push([{ role: "user", content: text }]);
    this.trim();
  }

  addAssistant(text: string, toolCalls: readonly LlmToolCall[] = []): void {
    this.current().push({ role: "assistant", content: text, toolCalls: [...toolCalls] });
    this.trim();
  }

  addToolResult(call: LlmToolCall, content: string): void {
    this.current().push({ role: "tool", toolCallId: call.id, name: call.name, content });
    this.trim();
  }

  /** The open exchange (a greeting before any caller message opens one of its own). */
  private current(): HistoryMessage[] {
    const last = this.exchanges.at(-1);
    if (last !== undefined) return last;
    const opening: HistoryMessage[] = [];
    this.exchanges.push(opening);
    return opening;
  }

  private trim(): void {
    let size = this.exchanges.flat().reduce((sum, message) => sum + sizeOf(message), 0);
    while (this.exchanges.length > 1 && size > this.maxHistoryChars) {
      const dropped = this.exchanges.shift() ?? [];
      size -= dropped.reduce((sum, message) => sum + sizeOf(message), 0);
    }
  }
}
