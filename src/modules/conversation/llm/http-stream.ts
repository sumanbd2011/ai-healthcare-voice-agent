import { isTimeoutError } from "../../../utils/async.js";
import type { LlmErrorCode } from "./llm.types.js";

/**
 * The lines of a streamed HTTP body (Ollama's NDJSON, OpenAI's server-sent events) as they arrive:
 * a line may be cut across network chunks (and a character across bytes), "\r\n" endings lose
 * their "\r" too, and a last line without a newline is still yielded. Stopping the iteration early
 * cancels the body.
 */
export async function* readLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffered = "";
  for await (const bytes of body) {
    buffered += decoder.decode(bytes, { stream: true });
    let newline = buffered.indexOf("\n");
    while (newline >= 0) {
      yield buffered.slice(0, newline).replace(/\r$/, "");
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf("\n");
    }
  }
  buffered += decoder.decode();
  if (buffered !== "") yield buffered.replace(/\r$/, "");
}

/** Why a request's own signal fired: the turn's time limit, or a cancel (barge-in, hang-up). */
export function abortCode(signal: AbortSignal): LlmErrorCode {
  return isTimeoutError(signal.reason) ? "timeout" : "aborted";
}
