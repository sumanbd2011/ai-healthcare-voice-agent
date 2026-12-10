import { z } from "zod";

import type { HealthCheck } from "../../../../interfaces/system.interface.js";

/**
 * The HTTP client for whisper.cpp's `whisper-server` (`POST /inference`, multipart form, see
 * docs/phase-05/step-5.6.md). One request per utterance: a 16 kHz 16-bit mono WAV in, text out.
 * The answer is read loosely (only the fields we use) and its text never leaves this process
 * except as a transcript event: it is PHI.
 */

export type FetchFunction = typeof fetch;

export interface WhisperTranscription {
  /** Cleaned text ("" when nothing was said). */
  text: string;
  /** Mean word probability (0–1), or null when the server sent no word details. */
  confidence: number | null;
}

export interface WhisperClient {
  transcribe(wav: Buffer, signal: AbortSignal): Promise<WhisperTranscription>;
}

/**
 * `unavailable`: no answer worth using (refused connection, timeout, 5xx, unreadable body): the
 * utterance is lost, a later one may work. `rejected`: the server refused this request (4xx).
 * `reason` is a short code for the logs, never the server's own text.
 */
export class WhisperRequestError extends Error {
  override readonly name = "WhisperRequestError";
  readonly kind: "unavailable" | "rejected";
  readonly reason: string;

  constructor(kind: "unavailable" | "rejected", reason: string) {
    super(`whisper-server request failed (${kind}: ${reason})`);
    this.kind = kind;
    this.reason = reason;
  }
}

const wordSchema = z.object({ word: z.string(), probability: z.number().min(0).max(1) });
/** `verbose_json`: the text, plus per-segment words with probabilities (both optional beyond `text`). */
const responseSchema = z.object({
  text: z.string(),
  segments: z.array(z.object({ words: z.array(wordSchema).optional() })).optional(),
});

/**
 * Whisper marks non-speech in brackets or asterisks ("[BLANK_AUDIO]", "(coughs)", "*music*"):
 * not words the caller said. Line breaks between its segments become spaces.
 */
export function cleanWhisperText(text: string): string {
  return text
    .replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function confidenceOf(segments: z.output<typeof responseSchema>["segments"]): number | null {
  const probabilities = (segments ?? []).flatMap((segment) => segment.words ?? []).filter((word) => /\w/.test(word.word)).map((word) => word.probability);
  if (probabilities.length === 0) return null;
  return Math.round((probabilities.reduce((sum, value) => sum + value, 0) / probabilities.length) * 1000) / 1000;
}

const isAbort = (error: unknown): boolean => error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");

export function createWhisperClient({ url, timeoutMs, fetch: fetchFn = fetch }: { url: string; timeoutMs: number; fetch?: FetchFunction }): WhisperClient {
  return {
    async transcribe(wav, signal) {
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "utterance.wav");
      form.append("response_format", "verbose_json");
      form.append("temperature", "0");
      const timeout = AbortSignal.timeout(timeoutMs);
      let body: string;
      let status: number;
      try {
        const response = await fetchFn(url, { method: "POST", body: form, signal: AbortSignal.any([signal, timeout]) });
        status = response.status;
        body = await response.text();
      } catch (error) {
        if (signal.aborted) throw error; // the caller cancelled (the call ended): not a failure
        if (timeout.aborted || isAbort(error)) throw new WhisperRequestError("unavailable", "TIMEOUT");
        throw new WhisperRequestError("unavailable", "CONNECTION");
      }
      if (status >= 400 && status < 500) throw new WhisperRequestError("rejected", `HTTP_${String(status)}`);
      if (status < 200 || status >= 300) throw new WhisperRequestError("unavailable", `HTTP_${String(status)}`);
      let parsed: z.output<typeof responseSchema>;
      try {
        parsed = responseSchema.parse(JSON.parse(body));
      } catch {
        throw new WhisperRequestError("unavailable", "BAD_RESPONSE");
      }
      return { text: cleanWhisperText(parsed.text), confidence: confidenceOf(parsed.segments) };
    },
  };
}

/** `/health/ready`: whisper-server answers `GET /health` (next to `/inference`) with 200 once its model is loaded. */
export function createLocalSttHealthCheck(url: string, fetchFn: FetchFunction = fetch): HealthCheck {
  const healthUrl = new URL("health", url).href;
  return {
    name: "speech-to-text",
    async check() {
      const response = await fetchFn(healthUrl, { signal: AbortSignal.timeout(2000) });
      await response.body?.cancel();
      if (!response.ok) throw new WhisperRequestError("unavailable", `HTTP_${String(response.status)}`);
    },
    describeFailure(error) {
      if (error instanceof WhisperRequestError) return error.reason;
      if (isAbort(error)) return "TIMEOUT";
      const code = error instanceof Error && typeof error.cause === "object" && error.cause !== null && "code" in error.cause ? error.cause.code : undefined;
      return code === "ECONNREFUSED" ? "CONNECTION_REFUSED" : "UNREACHABLE";
    },
  };
}
