import { z } from "zod";

/**
 * Deepgram live-streaming server messages (wss://api.deepgram.com/v1/listen), as documented at
 * developers.deepgram.com (Results, SpeechStarted, UtteranceEnd, Metadata, Error). Parsed loosely:
 * only the fields we use are checked, new fields are ignored. Times are SECONDS since the start of
 * THIS connection's audio.
 */

const wordSchema = z.looseObject({
  word: z.string(),
  start: z.number(),
  end: z.number(),
  confidence: z.number(),
  punctuated_word: z.string().optional(),
});

const alternativeSchema = z.looseObject({
  transcript: z.string(),
  confidence: z.number(),
  words: z.array(wordSchema).optional(),
});

export const deepgramResultsSchema = z.looseObject({
  type: z.literal("Results"),
  start: z.number(),
  duration: z.number(),
  /** The text for this stretch of audio will not change any more. */
  is_final: z.boolean().optional(),
  /** Endpointing: the speaker paused (Deepgram's `endpointing` quiet). Ends the utterance. */
  speech_final: z.boolean().optional(),
  channel: z.looseObject({ alternatives: z.array(alternativeSchema) }),
});

export const deepgramSpeechStartedSchema = z.looseObject({
  type: z.literal("SpeechStarted"),
  timestamp: z.number(),
});

export const deepgramUtteranceEndSchema = z.looseObject({
  type: z.literal("UtteranceEnd"),
  /** -1: nothing left to finalize (the docs say: ignore it). */
  last_word_end: z.number(),
});

export const deepgramMetadataSchema = z.looseObject({
  type: z.literal("Metadata"),
  request_id: z.string(),
});

export const deepgramErrorSchema = z.looseObject({
  type: z.literal("Error"),
});

export const deepgramMessageSchema = z.discriminatedUnion("type", [
  deepgramResultsSchema,
  deepgramSpeechStartedSchema,
  deepgramUtteranceEndSchema,
  deepgramMetadataSchema,
  deepgramErrorSchema,
]);

export type DeepgramResults = z.output<typeof deepgramResultsSchema>;
export type DeepgramMessage = z.output<typeof deepgramMessageSchema>;

/** Client control messages (text frames). Audio itself goes as binary frames. */
export const DEEPGRAM_KEEP_ALIVE = JSON.stringify({ type: "KeepAlive" });
export const DEEPGRAM_CLOSE_STREAM = JSON.stringify({ type: "CloseStream" });

/** A server text frame → a known message, or null (unknown type, bad JSON: ignored). */
export function parseDeepgramMessage(text: string): DeepgramMessage | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = deepgramMessageSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}
