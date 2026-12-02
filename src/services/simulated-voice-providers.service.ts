/**
 * Fake STT / LLM / TTS / data providers. They only wait (non-blocking) and return
 * canned data — no real APIs and no real patient data. Each accepts an AbortSignal,
 * the same way real SDKs (fetch, OpenAI, Deepgram...) do, so cancellation is realistic.
 */

import type { AudioChunk, PatientContext, SimulatedCallInput } from "../interfaces/voice-pipeline.interface.js";
import { delay } from "../utils/async.js";

export interface SimulationControl {
  latencyMs: number;
  shouldFail?: boolean;
  signal?: AbortSignal;
}

export async function speechToText(input: SimulatedCallInput, control: SimulationControl): Promise<string> {
  await delay(control.latencyMs, control.signal);
  if (control.shouldFail) throw new Error("Speech-to-text provider failed to transcribe the audio");
  return input.utterance;
}

export async function lookupPatientContext(
  callerPhone: string,
  control: SimulationControl,
): Promise<PatientContext> {
  await delay(control.latencyMs, control.signal);
  if (control.shouldFail) throw new Error(`Patient lookup failed for caller ${callerPhone.slice(-4).padStart(8, "*")}`);
  return { firstName: "Alex", nextAppointment: "Thursday at 9:30 AM" };
}

export interface LlmStreamControl {
  firstSentenceLatencyMs: number;
  nextSentenceLatencyMs: number;
  shouldFail?: boolean;
  signal?: AbortSignal;
}

function composeResponse(transcript: string, context: PatientContext | null): string[] {
  const greeting = context ? `Hi ${context.firstName}, thanks for calling.` : "Hi there, thanks for calling.";
  const understanding = transcript.toLowerCase().includes("reschedul")
    ? "I can help you reschedule your appointment."
    : "I can help you with that request.";
  const followUp = context
    ? `Your current appointment is ${context.nextAppointment}; which day works better for you?`
    : "Could you tell me your date of birth so I can find your record?";
  return [greeting, understanding, followUp];
}

/**
 * Streams the reply one sentence at a time, like a real LLM streaming API.
 * `async function*` makes an async generator: consume it with `for await`.
 */
export async function* streamLlmResponse(
  transcript: string,
  context: PatientContext | null,
  control: LlmStreamControl,
): AsyncGenerator<string> {
  const sentences = composeResponse(transcript, context);
  for (const [index, sentence] of sentences.entries()) {
    await delay(index === 0 ? control.firstSentenceLatencyMs : control.nextSentenceLatencyMs, control.signal);
    if (control.shouldFail) throw new Error("LLM provider returned HTTP 503");
    yield sentence;
  }
}

export async function textToSpeech(
  sentence: string,
  sentenceIndex: number,
  control: SimulationControl,
): Promise<AudioChunk> {
  await delay(control.latencyMs, control.signal);
  if (control.shouldFail) throw new Error(`Text-to-speech failed for sentence ${sentenceIndex + 1}`);
  // ~16 KB per second of 8 kHz mu-law audio; roughly 15 characters per second of speech.
  return { sentenceIndex, bytes: Math.round((sentence.length / 15) * 16_000) };
}

export async function saveTranscript(transcript: string, control: SimulationControl): Promise<void> {
  await delay(control.latencyMs, control.signal);
  if (control.shouldFail) throw new Error("Audit log storage is unavailable");
  void transcript; // a real implementation would persist it (with PHI safeguards)
}
