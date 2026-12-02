/**
 * Topic: sequential vs parallel processing of INDEPENDENT I/O.
 * Run: npm run examples:async -- sequential-vs-parallel
 *
 * Why can parallel be faster on a single thread?
 * Waiting for the network uses no CPU. Node hands the request to the OS, the thread
 * is free immediately, and it can start the next request. With three requests in
 * flight, the three waits overlap, so total ≈ the LONGEST wait instead of the SUM.
 *
 *   Sequential  |profile 300|appointments 200|hours 100|            ≈ 600 ms
 *   Parallel    |profile 300                  |                       ≈ 300 ms
 *               |appointments 200     |
 *               |hours 100 |
 */

import type { ProcessingReport } from "../../interfaces/processing.interface.js";
import { runInParallel } from "../../services/parallel-processing.service.js";
import { runSequentially } from "../../services/sequential-processing.service.js";
import { createIndependentRequestSpecs, toSimulatedTask } from "../../services/simulated-request.service.js";

function printReport<T>(report: ProcessingReport<T>): void {
  console.log(`\n  ${report.mode.toUpperCase()}: total ${report.totalDurationMs} ms, peak concurrency ${report.peakConcurrency}`);
  for (const outcome of report.outcomes) {
    const bar = " ".repeat(Math.round(outcome.startedAtMs / 20)) + "█".repeat(Math.max(1, Math.round(outcome.durationMs / 20)));
    console.log(
      `    ${outcome.name.padEnd(14)} ${String(outcome.startedAtMs).padStart(6)} → ${String(outcome.endedAtMs).padStart(6)} ms  ${bar}  ${outcome.status}`,
    );
  }
}

export async function runSequentialVsParallelExample(): Promise<void> {
  const tasks = createIndependentRequestSpecs().map(toSimulatedTask);

  const sequential = await runSequentially(tasks);
  const parallel = await runInParallel(tasks);

  printReport(sequential);
  printReport(parallel);

  const speedup = sequential.totalDurationMs / parallel.totalDurationMs;
  console.log(`\n  Parallel was ${speedup.toFixed(2)}x faster (saved ${Math.round(sequential.totalDurationMs - parallel.totalDurationMs)} ms).`);
  console.log(`  Sum of individual task durations: ${sequential.sumOfTaskDurationsMs} ms (sequential) vs ${parallel.sumOfTaskDurationsMs} ms (parallel)`);
  console.log("  → each task took just as long; parallel only overlapped the WAITING.");

  // Failure handling: one failed request does not lose the others' results.
  const withFailure = createIndependentRequestSpecs().map((spec) =>
    spec.name === "appointments" ? toSimulatedTask({ ...spec, failWith: "Scheduling API returned 500" }) : toSimulatedTask(spec),
  );
  const partial = await runInParallel(withFailure);
  console.log(`\n  With one failure: ${partial.fulfilledCount} fulfilled, ${partial.rejectedCount} rejected:`);
  partial.outcomes.forEach((o) => console.log(`    ${o.name}: ${o.status === "fulfilled" ? "ok" : o.error}`));
}
