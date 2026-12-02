/**
 * Topic: applying async concepts to a real-time voice agent turn.
 * Run: npm run examples:async -- voice-pipeline
 *
 * What depends on what?
 *
 *   caller audio ──► STT ──► transcript ──┬──► LLM ──► sentences ──► TTS ──► audio
 *                                         │     ▲
 *   caller phone ──► patient lookup ──────┼─────┘
 *                                         └──► save transcript (audit)
 *
 *  MUST be sequential: STT → LLM → TTS. The LLM can't answer words it hasn't heard,
 *                      and TTS can't speak text that doesn't exist yet.
 *  CAN be concurrent:  patient lookup ‖ STT     (lookup only needs the phone number)
 *                      save transcript ‖ LLM/TTS (saving only needs the transcript)
 *                      TTS of sentence 1 ‖ LLM generating sentence 2 (streaming)
 *
 * Running STT, LLM and TTS with Promise.all would be WRONG: the LLM would start with
 * no transcript. Concurrency is only for work that doesn't need each other's output.
 */

import type { PipelineEvent, VoiceTurnResult } from "../../interfaces/voice-pipeline.interface.js";
import { compareVoicePipelineStrategies, runVoiceTurn } from "../../services/voice-pipeline.service.js";

function logEvent(event: PipelineEvent): void {
  const symbol = event.type === "start" ? "▶" : event.type === "end" ? "✔" : "✘";
  const duration = event.durationMs === undefined ? "" : ` (${event.durationMs} ms)`;
  const detail = event.detail ? ` — ${event.detail}` : "";
  console.log(`    ${String(event.atMs).padStart(7)} ms  ${symbol} ${event.label}${duration}${detail}`);
}

function summarize(result: VoiceTurnResult): void {
  console.log(
    `    → status ${result.status}, first audio at ${result.timeToFirstAudioMs ?? "—"} ms, total ${result.totalDurationMs} ms, peak ${result.peakConcurrentOperations} concurrent`,
  );
  if (result.warnings.length > 0) console.log(`    → warnings: ${result.warnings.join("; ")}`);
  if (result.error) console.log(`    → error: ${result.error}`);
}

async function demoStrategiesLive(): Promise<void> {
  for (const strategy of ["sequential", "concurrent", "streaming"] as const) {
    console.log(`\n  ── ${strategy.toUpperCase()} ──`);
    summarize(await runVoiceTurn({ strategy, onEvent: logEvent }));
  }
}

async function demoComparison(): Promise<void> {
  console.log("\n  ── COMPARISON (same simulated latencies) ──");
  const { comparison } = await compareVoicePipelineStrategies({});
  console.log("    strategy     status      first audio   total");
  for (const row of comparison) {
    console.log(
      `    ${row.strategy.padEnd(12)} ${row.status.padEnd(11)} ${String(row.timeToFirstAudioMs).padStart(8)} ms ${String(row.totalDurationMs).padStart(8)} ms`,
    );
  }
  // Typical result (Windows 11, default latencies):
  //   sequential   completed     ~1150 ms   ~1570 ms
  //   concurrent   completed      ~990 ms   ~1150 ms
  //   streaming    completed      ~670 ms    ~980 ms
  // "First audio" is what the caller feels: the silence before the agent starts talking.
}

async function demoFailures(): Promise<void> {
  console.log("\n  ── FAILURE HANDLING (streaming strategy) ──");
  const scenarios = [
    { title: "STT fails (critical)", options: { failStages: ["stt"] as const } },
    { title: "patient lookup fails (non-critical)", options: { failStages: ["patientContext"] as const } },
    { title: "LLM provider error → fallback reply", options: { failStages: ["llm"] as const } },
    { title: "LLM too slow → timeout → fallback reply", options: { llmTimeoutMs: 100 } },
    { title: "transcript save fails (non-critical)", options: { failStages: ["saveTranscript"] as const } },
  ];
  for (const scenario of scenarios) {
    console.log(`\n  ${scenario.title}`);
    summarize(await runVoiceTurn({ strategy: "streaming", ...scenario.options }));
  }
}

async function demoCancellation(): Promise<void> {
  console.log("\n  ── CANCELLATION: caller hangs up 400 ms into the turn ──");
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error("Caller hung up")), 400);
  summarize(await runVoiceTurn({ strategy: "streaming", signal: controller.signal, onEvent: logEvent }));
  // Expected: in-flight stages end with "cancelled", no further stages start, status "cancelled".
}

export async function runVoicePipelineExample(): Promise<void> {
  await demoStrategiesLive();
  await demoComparison();
  await demoFailures();
  await demoCancellation();
}
