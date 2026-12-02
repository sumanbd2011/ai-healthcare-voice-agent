import type {
  AudioChunk,
  PatientContext,
  PipelineEvent,
  PipelineStrategy,
  SimulatedCallInput,
  StageLatencies,
  VoicePipelineOptions,
  VoiceStage,
  VoiceTurnResult,
  VoiceTurnStatus,
} from "../interfaces/voice-pipeline.interface.js";
import { err, ok, type Result } from "../types/result.types.js";
import { createDeadline, isTimeoutError, raceWithSignal } from "../utils/async.js";
import { getErrorMessage } from "../utils/error-message.js";
import { ConcurrencyTracker, roundMs, startStopwatch } from "../utils/timing.js";
import { ConcurrencyLimiter } from "./concurrency.service.js";
import {
  lookupPatientContext,
  saveTranscript,
  speechToText,
  streamLlmResponse,
  textToSpeech,
} from "./simulated-voice-providers.service.js";

/**
 * What each stage needs before it can start. This is the rule that decides what may
 * run concurrently: two stages can overlap only if neither depends on the other.
 *
 * STT → LLM → TTS is a dependency CHAIN, so those three can never run in parallel
 * for the same sentence. patientContext and saveTranscript are side branches that
 * CAN overlap with the chain.
 */
export const VOICE_STAGE_DEPENDENCIES: Readonly<Record<VoiceStage, readonly VoiceStage[]>> = {
  stt: [],
  patientContext: [],
  llm: ["stt", "patientContext"],
  tts: ["llm"],
  saveTranscript: ["stt"],
};

export const PIPELINE_STRATEGIES = ["sequential", "concurrent", "streaming"] as const satisfies readonly PipelineStrategy[];

export const VOICE_STAGES = [
  "stt",
  "patientContext",
  "llm",
  "tts",
  "saveTranscript",
] as const satisfies readonly VoiceStage[];

export const DEFAULT_STAGE_LATENCIES: Readonly<StageLatencies> = {
  stt: 200,
  patientContext: 150,
  llmFirstSentence: 300,
  llmNextSentence: 150,
  ttsPerSentence: 150,
  saveTranscript: 100,
};

export const DEFAULT_CALL_INPUT: Readonly<SimulatedCallInput> = {
  callerPhone: "+1-555-0100",
  utterance: "Hi, I need to reschedule my appointment on Thursday.",
};

export const FALLBACK_RESPONSE =
  "I'm sorry, I'm having trouble right now. Let me connect you with a member of our staff.";

const DEFAULT_LLM_TIMEOUT_MS = 2_000;
const DEFAULT_TTS_CONCURRENCY = 2;

/** All mutable state for one turn: clock, timeline, cancellation and partial results. */
class TurnContext {
  readonly clock = startStopwatch();
  readonly timeline: PipelineEvent[] = [];
  readonly warnings: string[] = [];
  readonly tracker = new ConcurrencyTracker();
  readonly latencies: StageLatencies;
  readonly input: SimulatedCallInput;
  readonly llmTimeoutMs: number;
  readonly ttsConcurrency: number;

  transcript: string | null = null;
  sentences: string[] = [];
  audioChunks: AudioChunk[] = [];
  firstAudioAtMs: number | null = null;

  /** Internal controller: aborted by the caller's signal OR by us when a critical stage fails. */
  private readonly controller = new AbortController();
  private readonly inFlight: Promise<unknown>[] = [];
  private readonly failStages: ReadonlySet<VoiceStage>;
  private readonly onEvent: ((event: PipelineEvent) => void) | undefined;
  private readonly detachParentSignal: () => void;

  constructor(options: VoicePipelineOptions) {
    this.latencies = { ...DEFAULT_STAGE_LATENCIES, ...options.latencies };
    this.input = options.input ?? DEFAULT_CALL_INPUT;
    this.llmTimeoutMs = options.llmTimeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
    this.ttsConcurrency = options.ttsConcurrency ?? DEFAULT_TTS_CONCURRENCY;
    this.failStages = new Set(options.failStages ?? []);
    this.onEvent = options.onEvent;

    const parent = options.signal;
    const onParentAbort = (): void => this.controller.abort(parent?.reason);
    if (parent?.aborted) onParentAbort();
    else parent?.addEventListener("abort", onParentAbort, { once: true });
    this.detachParentSignal = () => parent?.removeEventListener("abort", onParentAbort);
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  shouldFail(stage: VoiceStage): boolean {
    return this.failStages.has(stage);
  }

  cancel(reason: unknown): void {
    this.controller.abort(reason);
  }

  markAudioReady(chunk: AudioChunk): void {
    this.audioChunks.push(chunk);
    if (chunk.sentenceIndex === 0) this.firstAudioAtMs = this.clock.elapsed();
  }

  /** Runs one stage, recording start/end/error and how many stages overlap. Rejections propagate. */
  async runStage<T>(stage: VoiceStage, label: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const startedAt = this.clock.elapsed();
    this.emit({ atMs: startedAt, stage, label, type: "start" });
    this.tracker.enter();
    try {
      const value = await work(this.signal);
      const endedAt = this.clock.elapsed();
      this.emit({ atMs: endedAt, stage, label, type: "end", durationMs: roundMs(endedAt - startedAt) });
      return value;
    } catch (error: unknown) {
      const endedAt = this.clock.elapsed();
      this.emit({
        atMs: endedAt,
        stage,
        label,
        type: "error",
        durationMs: roundMs(endedAt - startedAt),
        detail: this.signal.aborted ? "cancelled" : getErrorMessage(error),
      });
      throw error;
    } finally {
      this.tracker.exit();
    }
  }

  /**
   * Starts a NON-critical stage immediately and returns a promise that never rejects:
   * on failure it records a warning and resolves with `fallback`. The promise is tracked,
   * so the turn never returns while this work is still running.
   */
  startOptional<T, F>(stage: VoiceStage, label: string, work: (signal: AbortSignal) => Promise<T>, fallback: F) {
    const promise = this.runStage(stage, label, work).catch((error: unknown): F => {
      if (!this.signal.aborted) this.warnings.push(`${label} failed (${getErrorMessage(error)}); continued without it`);
      return fallback;
    });
    return this.track(promise);
  }

  track<T>(promise: Promise<T>): Promise<T> {
    this.inFlight.push(promise);
    return promise;
  }

  /** Waits for every tracked operation, so no work (or timeline event) outlives the turn. */
  async drain(): Promise<void> {
    await Promise.allSettled(this.inFlight);
    this.detachParentSignal();
  }

  private emit(event: PipelineEvent): void {
    this.timeline.push(event);
    this.onEvent?.(event);
  }
}

// ---------------------------------------------------------------------------
// Building blocks shared by the strategies
// ---------------------------------------------------------------------------

function transcribe(turn: TurnContext): Promise<string> {
  return turn.runStage("stt", "speech-to-text", (signal) =>
    speechToText(turn.input, { latencyMs: turn.latencies.stt, shouldFail: turn.shouldFail("stt"), signal }),
  );
}

function startPatientLookup(turn: TurnContext): Promise<PatientContext | null> {
  return turn.startOptional(
    "patientContext",
    "patient context lookup",
    (signal) =>
      lookupPatientContext(turn.input.callerPhone, {
        latencyMs: turn.latencies.patientContext,
        shouldFail: turn.shouldFail("patientContext"),
        signal,
      }),
    null,
  );
}

function startSavingTranscript(turn: TurnContext, transcript: string): Promise<void> {
  return turn.startOptional(
    "saveTranscript",
    "save transcript",
    (signal) =>
      saveTranscript(transcript, {
        latencyMs: turn.latencies.saveTranscript,
        shouldFail: turn.shouldFail("saveTranscript"),
        signal,
      }),
    undefined,
  );
}

/** Synthesizes one sentence through the limiter. Never rejects: returns a Result instead. */
function synthesize(
  turn: TurnContext,
  limiter: ConcurrencyLimiter,
  sentence: string,
  index: number,
): Promise<Result<AudioChunk, string>> {
  const promise = limiter
    .run(
      () =>
        turn.runStage("tts", `text-to-speech #${index + 1}`, (signal) =>
          textToSpeech(sentence, index, {
            latencyMs: turn.latencies.ttsPerSentence,
            shouldFail: turn.shouldFail("tts"),
            signal,
          }),
        ),
      turn.signal,
    )
    .then(
      (chunk): Result<AudioChunk, string> => {
        turn.markAudioReady(chunk);
        return ok(chunk);
      },
      (error: unknown): Result<AudioChunk, string> => err(getErrorMessage(error)),
    );
  return turn.track(promise);
}

/**
 * Runs the LLM with a time budget. `onSentence` is called for each sentence as it streams in.
 * On timeout or provider failure the agent speaks a safe fallback instead (degraded, not failed).
 * Cancellation of the whole turn is re-thrown.
 */
async function generateResponse(
  turn: TurnContext,
  transcript: string,
  context: PatientContext | null,
  onSentence: (sentence: string) => void,
): Promise<void> {
  const deadline = createDeadline(turn.llmTimeoutMs, {
    signal: turn.signal,
    message: `LLM did not finish within ${turn.llmTimeoutMs}ms`,
  });

  try {
    await turn.runStage("llm", "LLM response", async () => {
      const consume = async (): Promise<void> => {
        const stream = streamLlmResponse(transcript, context, {
          firstSentenceLatencyMs: turn.latencies.llmFirstSentence,
          nextSentenceLatencyMs: turn.latencies.llmNextSentence,
          shouldFail: turn.shouldFail("llm"),
          signal: deadline.signal,
        });
        for await (const sentence of stream) onSentence(sentence);
      };
      // raceWithSignal rejects with the TimeoutError itself, not a generic AbortError.
      await raceWithSignal(consume(), deadline.signal);
    });
  } catch (error: unknown) {
    if (turn.signal.aborted) throw error;
    const reason = isTimeoutError(error) ? "timed out" : `failed (${getErrorMessage(error)})`;
    turn.warnings.push(`LLM ${reason}; used the fallback reply`);
    onSentence(FALLBACK_RESPONSE);
  } finally {
    deadline.dispose();
  }
}

function firstAudioError(results: readonly Result<AudioChunk, string>[]): string | undefined {
  for (const result of results) {
    if (!result.ok) return result.error;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Strategies
// ---------------------------------------------------------------------------

/** Baseline: everything awaited in order. Correct, but every wait adds up. */
async function runSequentialTurn(turn: TurnContext): Promise<Result<AudioChunk, string>[]> {
  turn.transcript = await transcribe(turn);
  const context = await startPatientLookup(turn); // waits even though it didn't need the transcript

  const sentences: string[] = [];
  await generateResponse(turn, turn.transcript, context, (sentence) => sentences.push(sentence));
  turn.sentences = sentences;

  const limiter = new ConcurrencyLimiter(1);
  const audio: Result<AudioChunk, string>[] = [];
  for (const [index, sentence] of sentences.entries()) {
    audio.push(await synthesize(turn, limiter, sentence, index));
  }

  await startSavingTranscript(turn, turn.transcript);
  return audio;
}

/**
 * Overlaps only INDEPENDENT work:
 * - patient lookup runs alongside STT (it only needs the phone number)
 * - saving the transcript runs alongside LLM + TTS (it only needs the transcript)
 * - once the full reply is known, sentences are synthesized concurrently (limited)
 * The STT → LLM → TTS chain still runs in order.
 */
async function runConcurrentTurn(turn: TurnContext): Promise<Result<AudioChunk, string>[]> {
  const contextPromise = startPatientLookup(turn); // started, not awaited yet
  turn.transcript = await transcribe(turn);
  const savePromise = startSavingTranscript(turn, turn.transcript);

  const context = await contextPromise; // LLM needs BOTH transcript and context
  const sentences: string[] = [];
  await generateResponse(turn, turn.transcript, context, (sentence) => sentences.push(sentence));
  turn.sentences = sentences;

  const limiter = new ConcurrencyLimiter(turn.ttsConcurrency);
  const audio = await Promise.all(sentences.map((sentence, index) => synthesize(turn, limiter, sentence, index)));

  await savePromise;
  return audio;
}

/**
 * Concurrent + pipelined: TTS for sentence 1 starts as soon as the LLM produces it,
 * while the LLM is still generating sentence 2. The dependency rule still holds per
 * sentence (TTS #n starts only after LLM sentence n exists), but the caller hears
 * audio much sooner.
 */
async function runStreamingTurn(turn: TurnContext): Promise<Result<AudioChunk, string>[]> {
  const contextPromise = startPatientLookup(turn);
  turn.transcript = await transcribe(turn);
  const savePromise = startSavingTranscript(turn, turn.transcript);

  const context = await contextPromise;
  const limiter = new ConcurrencyLimiter(turn.ttsConcurrency);
  const pendingAudio: Promise<Result<AudioChunk, string>>[] = [];

  await generateResponse(turn, turn.transcript, context, (sentence) => {
    const index = turn.sentences.length;
    turn.sentences.push(sentence);
    // synthesize() never rejects, so holding these promises while the LLM keeps
    // streaming cannot cause an unhandled rejection.
    pendingAudio.push(synthesize(turn, limiter, sentence, index));
  });

  const audio = await Promise.all(pendingAudio);
  await savePromise;
  return audio;
}

const STRATEGIES: Record<PipelineStrategy, (turn: TurnContext) => Promise<Result<AudioChunk, string>[]>> = {
  sequential: runSequentialTurn,
  concurrent: runConcurrentTurn,
  streaming: runStreamingTurn,
};

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Simulates one conversational turn (caller speaks → agent replies) with the chosen strategy. */
export async function runVoiceTurn(options: VoicePipelineOptions): Promise<VoiceTurnResult> {
  const turn = new TurnContext(options);
  let status: VoiceTurnStatus;
  let error: string | null = null;

  try {
    const audio = await STRATEGIES[options.strategy](turn);
    const audioError = firstAudioError(audio);
    if (audioError !== undefined) {
      status = turn.signal.aborted ? "cancelled" : "failed";
      error = audioError;
    } else {
      status = turn.warnings.length > 0 ? "degraded" : "completed";
    }
  } catch (caught: unknown) {
    status = turn.signal.aborted ? "cancelled" : "failed";
    error = status === "cancelled" ? `Cancelled: ${getErrorMessage(turn.signal.reason)}` : getErrorMessage(caught);
    // A critical stage failed: stop any independent work that is still running.
    turn.cancel(caught);
  } finally {
    await turn.drain();
  }

  turn.audioChunks.sort((a, b) => a.sentenceIndex - b.sentenceIndex);

  return {
    strategy: options.strategy,
    status,
    transcript: turn.transcript,
    responseSentences: turn.sentences,
    audioChunks: turn.audioChunks.length,
    timeToFirstAudioMs: turn.firstAudioAtMs,
    totalDurationMs: turn.clock.elapsed(),
    peakConcurrentOperations: turn.tracker.peak,
    warnings: turn.warnings,
    error,
    timeline: turn.timeline,
  };
}

export interface StrategyComparison {
  strategy: PipelineStrategy;
  status: VoiceTurnStatus;
  totalDurationMs: number;
  timeToFirstAudioMs: number | null;
  peakConcurrentOperations: number;
}

export interface VoicePipelineComparison {
  comparison: StrategyComparison[];
  results: VoiceTurnResult[];
}

/**
 * Runs the same turn with every strategy, one strategy at a time, so their timings
 * don't interfere with each other.
 */
export async function compareVoicePipelineStrategies(
  options: Omit<VoicePipelineOptions, "strategy">,
  strategies: readonly PipelineStrategy[] = PIPELINE_STRATEGIES,
): Promise<VoicePipelineComparison> {
  const results: VoiceTurnResult[] = [];
  for (const strategy of strategies) {
    results.push(await runVoiceTurn({ ...options, strategy }));
  }

  return {
    comparison: results.map((result) => ({
      strategy: result.strategy,
      status: result.status,
      totalDurationMs: result.totalDurationMs,
      timeToFirstAudioMs: result.timeToFirstAudioMs,
      peakConcurrentOperations: result.peakConcurrentOperations,
    })),
    results,
  };
}
