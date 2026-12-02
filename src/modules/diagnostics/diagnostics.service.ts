import type { NamedTask, ProcessingReport } from "../../interfaces/processing.interface.js";
import type { PipelineStrategy, VoiceStage } from "../../interfaces/voice-pipeline.interface.js";
import { runWithConcurrencyLimit } from "../../services/concurrency.service.js";
import { compareBlockingAndNonBlocking, traceEventLoopOrder } from "../../services/event-loop.service.js";
import { runInParallel } from "../../services/parallel-processing.service.js";
import { runSequentially } from "../../services/sequential-processing.service.js";
import { createIndependentRequestSpecs, toSimulatedTask } from "../../services/simulated-request.service.js";
import {
  compareVoicePipelineStrategies,
  VOICE_STAGE_DEPENDENCIES,
  type VoicePipelineComparison,
} from "../../services/voice-pipeline.service.js";

/**
 * Composes the async-processing services into diagnostic payloads.
 * Development-only: these endpoints deliberately consume time (and, for the
 * event-loop demo, briefly block the thread).
 */

function speedup(slowMs: number, fastMs: number): number {
  return fastMs > 0 ? Math.round((slowMs / fastMs) * 100) / 100 : 0;
}

export async function getEventLoopDiagnostics(blockMs: number) {
  const executionOrder = await traceEventLoopOrder();
  const blocking = await compareBlockingAndNonBlocking(blockMs);

  return {
    executionOrder,
    rules: [
      "Synchronous code always runs to completion first.",
      "process.nextTick callbacks run before promise microtasks.",
      "All microtasks (promises, queueMicrotask) run before the event loop moves to the next phase.",
      "Inside an I/O callback, setImmediate runs before setTimeout(0).",
    ],
    blocking,
    lesson: `A 0 ms timer waited about ${blocking.blockingActualDelayMs} ms while synchronous code blocked the thread, versus about ${blocking.nonBlockingActualDelayMs} ms while awaiting. Never block the event loop in a real-time voice service.`,
  };
}

export async function getProcessingDiagnostics() {
  const tasks = createIndependentRequestSpecs().map(toSimulatedTask);
  const sequential = await runSequentially(tasks);
  const parallel = await runInParallel(tasks);

  return {
    scenario: "Three independent simulated API requests made when a call starts",
    sequential,
    parallel,
    speedup: speedup(sequential.totalDurationMs, parallel.totalDurationMs),
    timeSavedMs: Math.round(sequential.totalDurationMs - parallel.totalDurationMs),
    explanation:
      "Sequential time is roughly the sum of all delays; parallel time is roughly the longest delay, because the waits overlap.",
  };
}

function createConcurrencyDemoTasks(taskCount: number): NamedTask<string>[] {
  return Array.from({ length: taskCount }, (_unused, index) => {
    const name = `task-${index + 1}`;
    return toSimulatedTask({
      name,
      delayMs: 100 + (index % 3) * 50,
      result: `${name} done`,
      // One task fails on purpose to show that a rejection doesn't stop or lose the others.
      ...(index === 3 ? { failWith: "Simulated provider error (HTTP 500)" } : {}),
    });
  });
}

export async function getConcurrencyDiagnostics(limit: number, taskCount: number) {
  const tasks = createConcurrencyDemoTasks(taskCount);
  const unlimited: ProcessingReport<string> = await runInParallel(tasks);
  const limited: ProcessingReport<string> = await runWithConcurrencyLimit(tasks, limit);

  return {
    limit,
    taskCount,
    unlimited,
    limited,
    explanation: `With no limit all ${taskCount} tasks ran at once (peak ${unlimited.peakConcurrency}). With a limit of ${limit}, at most ${limited.peakConcurrency} ran at once and the rest waited in a queue; every result, including the failure, was kept.`,
  };
}

export interface VoicePipelineDiagnosticsOptions {
  strategy: PipelineStrategy | undefined;
  failStage: VoiceStage | undefined;
  llmTimeoutMs: number;
  signal: AbortSignal;
}

export async function getVoicePipelineDiagnostics({
  strategy,
  failStage,
  llmTimeoutMs,
  signal,
}: VoicePipelineDiagnosticsOptions): Promise<VoicePipelineComparison & { dependencies: typeof VOICE_STAGE_DEPENDENCIES }> {
  const comparison = await compareVoicePipelineStrategies(
    { llmTimeoutMs, signal, ...(failStage ? { failStages: [failStage] } : {}) },
    strategy ? [strategy] : undefined,
  );
  return { dependencies: VOICE_STAGE_DEPENDENCIES, ...comparison };
}
