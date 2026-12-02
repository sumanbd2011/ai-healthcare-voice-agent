import type { ProcessingMode, ProcessingReport, TaskOutcome } from "../interfaces/processing.interface.js";
import { getErrorMessage } from "./error-message.js";

/** Rounds to 0.1 ms: enough precision for reports, without noisy decimals. */
export function roundMs(ms: number): number {
  return Math.round(ms * 10) / 10;
}

export interface Stopwatch {
  /** `performance.now()` value when the stopwatch started. */
  readonly startedAt: number;
  /** Milliseconds since start. */
  elapsed(): number;
}

/**
 * `performance.now()` is a monotonic, sub-millisecond clock. Unlike `Date.now()`
 * it never jumps when the system clock changes, so it is the right tool for durations.
 */
export function startStopwatch(): Stopwatch {
  const startedAt = performance.now();
  return { startedAt, elapsed: () => roundMs(performance.now() - startedAt) };
}

export interface Measured<T> {
  value: T;
  durationMs: number;
}

/** Runs `fn` and returns its value together with how long it took. Rejections propagate unchanged. */
export async function measure<T>(fn: () => Promise<T>): Promise<Measured<T>> {
  const stopwatch = startStopwatch();
  const value = await fn();
  return { value, durationMs: stopwatch.elapsed() };
}

/** Counts how many tasks are in flight right now, and the highest count seen. */
export class ConcurrencyTracker {
  private activeCount = 0;
  private peakCount = 0;

  enter(): void {
    this.activeCount += 1;
    this.peakCount = Math.max(this.peakCount, this.activeCount);
  }

  exit(): void {
    this.activeCount -= 1;
  }

  get active(): number {
    return this.activeCount;
  }

  get peak(): number {
    return this.peakCount;
  }
}

/**
 * Runs one task and records its timing relative to `batchClock`.
 * Never rejects: failures become `{ status: "rejected" }` outcomes, so no result is lost.
 */
export async function measureTask<T>(
  name: string,
  run: () => Promise<T>,
  batchClock: Stopwatch,
  tracker?: ConcurrencyTracker,
): Promise<TaskOutcome<T>> {
  const startedAtMs = batchClock.elapsed();
  tracker?.enter();
  try {
    const value = await run();
    const endedAtMs = batchClock.elapsed();
    return { name, status: "fulfilled", value, startedAtMs, endedAtMs, durationMs: roundMs(endedAtMs - startedAtMs) };
  } catch (error: unknown) {
    const endedAtMs = batchClock.elapsed();
    return {
      name,
      status: "rejected",
      error: getErrorMessage(error),
      startedAtMs,
      endedAtMs,
      durationMs: roundMs(endedAtMs - startedAtMs),
    };
  } finally {
    tracker?.exit();
  }
}

/** Builds the summary shared by sequential, parallel and limited processing. */
export function buildProcessingReport<T>(
  mode: ProcessingMode,
  outcomes: TaskOutcome<T>[],
  batchClock: Stopwatch,
  tracker: ConcurrencyTracker,
): ProcessingReport<T> {
  return {
    mode,
    totalDurationMs: batchClock.elapsed(),
    sumOfTaskDurationsMs: roundMs(outcomes.reduce((sum, outcome) => sum + outcome.durationMs, 0)),
    peakConcurrency: tracker.peak,
    fulfilledCount: outcomes.filter((outcome) => outcome.status === "fulfilled").length,
    rejectedCount: outcomes.filter((outcome) => outcome.status === "rejected").length,
    outcomes,
  };
}
