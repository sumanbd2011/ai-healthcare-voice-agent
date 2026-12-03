import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  PipelineEvent,
  PipelineStrategy,
  StageLatencies,
  VoiceTurnResult,
} from "../../src/interfaces/voice-pipeline.interface.js";
import {
  compareVoicePipelineStrategies,
  FALLBACK_RESPONSE,
  runVoiceTurn,
  VOICE_STAGE_DEPENDENCIES,
} from "../../src/services/voice-pipeline.service.js";
import { withFakeTime } from "../helpers/fake-time.js";

// Runs on fake time: each simulated provider takes exactly its latency, so timelines
// are exact virtual milliseconds and the suite is immune to machine load.
const LATENCIES: StageLatencies = {
  stt: 60,
  patientContext: 40,
  llmFirstSentence: 80,
  llmNextSentence: 40,
  ttsPerSentence: 40,
  saveTranscript: 30,
};

type TurnOptions = Partial<Parameters<typeof runVoiceTurn>[0]>;

/** Runs one turn on fake time. `abortAt` aborts the turn's signal at that virtual time. */
const run = (strategy: PipelineStrategy, extra: TurnOptions = {}, abortAt?: { at: number; reason?: Error }) =>
  withFakeTime(async (clock) => {
    let signal = extra.signal;
    if (abortAt) {
      const controller = new AbortController();
      setTimeout(() => controller.abort(abortAt.reason), abortAt.at);
      signal = controller.signal;
    }
    return clock.run(runVoiceTurn({ strategy, latencies: LATENCIES, ...extra, ...(signal ? { signal } : {}) }));
  });

const firstEvent = (result: VoiceTurnResult, label: string, type: PipelineEvent["type"]) =>
  result.timeline.find((e) => e.label === label && e.type === type);

const stageEvents = (result: VoiceTurnResult, stage: PipelineEvent["stage"], type: PipelineEvent["type"]) =>
  result.timeline.filter((e) => e.stage === stage && e.type === type);

describe("Voice pipeline: happy path", () => {
  for (const strategy of ["sequential", "concurrent", "streaming"] as const) {
    it(`${strategy}: completes with a transcript, 3 sentences and 3 audio chunks`, async () => {
      const result = await run(strategy);
      assert.equal(result.status, "completed");
      assert.match(result.transcript ?? "", /reschedule/);
      assert.equal(result.responseSentences.length, 3);
      assert.equal(result.audioChunks, 3);
      assert.ok(result.timeToFirstAudioMs !== null && result.timeToFirstAudioMs > 0);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.error, null);
    });
  }
});

describe("Voice pipeline: dependency rules are never violated", () => {
  for (const strategy of ["sequential", "concurrent", "streaming"] as const) {
    it(`${strategy}: every stage starts only after the stages it depends on`, async () => {
      const result = await run(strategy);

      for (const start of result.timeline.filter((e) => e.type === "start")) {
        for (const dependency of VOICE_STAGE_DEPENDENCIES[start.stage]) {
          if (strategy === "streaming" && start.stage === "tts" && dependency === "llm") continue; // checked below
          const dependencyEnds = stageEvents(result, dependency, "end");
          assert.ok(dependencyEnds.length > 0, `${dependency} should have finished`);
          for (const end of dependencyEnds) {
            assert.ok(end.atMs <= start.atMs, `${start.label} started at ${start.atMs} before ${dependency} ended at ${end.atMs}`);
          }
        }
      }
    });
  }

  it("streaming: TTS #1 waits for the first LLM sentence but starts before the LLM finishes", async () => {
    const result = await run("streaming");
    const llmStart = firstEvent(result, "LLM response", "start");
    const llmEnd = firstEvent(result, "LLM response", "end");
    const tts1Start = firstEvent(result, "text-to-speech #1", "start");
    assert.ok(llmStart && llmEnd && tts1Start);
    assert.equal(tts1Start.atMs, llmStart.atMs + LATENCIES.llmFirstSentence, "TTS #1 starts the moment LLM sentence 1 exists");
    assert.ok(tts1Start.atMs < llmEnd.atMs, "TTS #1 should overlap the remaining LLM generation");
  });
});

describe("Voice pipeline: concurrency where it is allowed", () => {
  it("sequential never overlaps operations", async () => {
    assert.equal((await run("sequential")).peakConcurrentOperations, 1);
  });

  it("concurrent starts the patient lookup before STT finishes", async () => {
    const result = await run("concurrent");
    const lookupStart = firstEvent(result, "patient context lookup", "start");
    const sttEnd = firstEvent(result, "speech-to-text", "end");
    assert.ok(lookupStart && sttEnd && lookupStart.atMs < sttEnd.atMs);
    assert.ok(result.peakConcurrentOperations >= 2);
  });

  it("streaming has the lowest time-to-first-audio, sequential the highest", async () => {
    const { comparison } = await withFakeTime((clock) => clock.run(compareVoicePipelineStrategies({ latencies: LATENCIES })));
    const firstAudio = (strategy: PipelineStrategy) =>
      comparison.find((c) => c.strategy === strategy)?.timeToFirstAudioMs ?? Number.POSITIVE_INFINITY;

    assert.ok(firstAudio("streaming") < firstAudio("concurrent"), JSON.stringify(comparison));
    assert.ok(firstAudio("concurrent") < firstAudio("sequential"), JSON.stringify(comparison));
    // Exact with fake time: sequential 60+40+160+40, concurrent max(60,40)+160+40, streaming 60+80+40
    assert.deepEqual(
      [firstAudio("sequential"), firstAudio("concurrent"), firstAudio("streaming")],
      [300, 260, 180],
    );
  });
});

describe("Voice pipeline: failure handling", () => {
  it("STT failure fails the turn and cancels the in-flight patient lookup", async () => {
    const result = await run("concurrent", { failStages: ["stt"] });
    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /Speech-to-text/);
    assert.equal(stageEvents(result, "llm", "start").length, 0, "LLM must not start without a transcript");
    assert.deepEqual(result.warnings, [], "cancelling the lookup is not a separate warning");
  });

  it("patient lookup failure degrades gracefully: the agent still answers", async () => {
    const result = await run("streaming", { failStages: ["patientContext"] });
    assert.equal(result.status, "degraded");
    assert.equal(result.audioChunks, 3);
    assert.match(result.responseSentences[0] ?? "", /Hi there/);
  });

  it("LLM failure falls back to a safe reply", async () => {
    const result = await run("concurrent", { failStages: ["llm"] });
    assert.equal(result.status, "degraded");
    assert.deepEqual(result.responseSentences, [FALLBACK_RESPONSE]);
    assert.equal(result.audioChunks, 1);
  });

  it("LLM timeout falls back to a safe reply", async () => {
    const result = await run("streaming", { llmTimeoutMs: 30 });
    assert.equal(result.status, "degraded");
    assert.ok(result.warnings.some((w) => w.includes("timed out")));
    assert.deepEqual(result.responseSentences, [FALLBACK_RESPONSE]);
  });

  it("TTS failure fails the turn (the caller would hear nothing)", async () => {
    const result = await run("streaming", { failStages: ["tts"] });
    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /Text-to-speech/);
  });

  it("transcript save failure is non-critical", async () => {
    const result = await run("sequential", { failStages: ["saveTranscript"] });
    assert.equal(result.status, "degraded");
    assert.equal(result.audioChunks, 3);
  });
});

describe("Voice pipeline: cancellation", () => {
  it("aborting the signal cancels the turn and stops later stages", async () => {
    // 100 ms is during the LLM stage
    const result = await run("streaming", {}, { at: 100, reason: new Error("Caller hung up") });

    assert.equal(result.status, "cancelled");
    assert.match(result.error ?? "", /Caller hung up/);
    assert.equal(result.totalDurationMs, 100, "stopped at the moment of the abort");
    assert.equal(stageEvents(result, "tts", "end").length, 0);
  });

  it("an already-aborted signal cancels before any work completes", async () => {
    const result = await run("concurrent", { signal: AbortSignal.abort(new Error("Call ended")) });
    assert.equal(result.status, "cancelled");
    assert.equal(result.timeline.filter((e) => e.type === "end").length, 0);
  });

  it("leaves no background work running after it returns", async () => {
    await withFakeTime(async (clock) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 20);
      const result = await clock.run(runVoiceTurn({ strategy: "concurrent", latencies: LATENCIES, signal: controller.signal }));
      const eventsAtReturn = result.timeline.length;
      await clock.advance(500); // longer than the whole uncancelled turn
      assert.equal(result.timeline.length, eventsAtReturn, "no events should be recorded after the turn returned");
    });
  });
});
