/**
 * Stages of one conversational "turn": the caller speaks, the agent answers.
 *
 *   stt            audio → transcript                       (needs: caller audio)
 *   patientContext caller phone → patient record            (needs: caller phone only)
 *   llm            transcript + context → response text     (needs: stt AND patientContext)
 *   tts            response sentence → audio                (needs: that llm sentence)
 *   saveTranscript transcript → audit log                   (needs: stt only)
 */
export type VoiceStage = "stt" | "patientContext" | "llm" | "tts" | "saveTranscript";

/**
 * sequential: every stage awaited one after another (simple, slowest)
 * concurrent: independent stages overlap; dependent stages still wait for their inputs
 * streaming:  concurrent + TTS starts on each LLM sentence as soon as it is generated
 */
export type PipelineStrategy = "sequential" | "concurrent" | "streaming";

export interface StageLatencies {
  stt: number;
  patientContext: number;
  llmFirstSentence: number;
  llmNextSentence: number;
  ttsPerSentence: number;
  saveTranscript: number;
}

export interface SimulatedCallInput {
  callerPhone: string;
  /** Stands in for the caller's audio: the simulated STT "transcribes" it to this text. */
  utterance: string;
}

export interface PatientContext {
  firstName: string;
  nextAppointment: string;
}

export interface AudioChunk {
  sentenceIndex: number;
  bytes: number;
}

export type PipelineEventType = "start" | "end" | "error";

export interface PipelineEvent {
  /** Milliseconds since the turn started. */
  atMs: number;
  stage: VoiceStage;
  label: string;
  type: PipelineEventType;
  durationMs?: number;
  detail?: string;
}

export interface VoicePipelineOptions {
  strategy: PipelineStrategy;
  input?: SimulatedCallInput;
  latencies?: Partial<StageLatencies>;
  /** Stages that should fail, for testing failure handling. */
  failStages?: readonly VoiceStage[];
  /** Budget for the whole LLM response. On timeout the agent uses a fallback reply. */
  llmTimeoutMs?: number;
  /** Max TTS requests in flight at once (providers rate-limit). */
  ttsConcurrency?: number;
  /** Abort to cancel the turn, e.g. when the caller hangs up or interrupts. */
  signal?: AbortSignal;
  /** Called for every start/end/error event as it happens (for live logging). */
  onEvent?: (event: PipelineEvent) => void;
}

/**
 * completed: everything worked
 * degraded:  the caller got an answer, but a non-critical step failed or fell back
 * failed:    a critical step (STT or TTS) failed; the caller got no usable answer
 * cancelled: the turn was aborted via the signal
 */
export type VoiceTurnStatus = "completed" | "degraded" | "failed" | "cancelled";

export interface VoiceTurnResult {
  strategy: PipelineStrategy;
  status: VoiceTurnStatus;
  transcript: string | null;
  responseSentences: string[];
  audioChunks: number;
  /** When the first sentence of audio was ready to play: the latency the caller feels. */
  timeToFirstAudioMs: number | null;
  totalDurationMs: number;
  peakConcurrentOperations: number;
  warnings: string[];
  error: string | null;
  timeline: PipelineEvent[];
}
