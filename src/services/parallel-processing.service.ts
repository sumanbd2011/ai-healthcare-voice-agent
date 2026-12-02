import type { NamedTask, ProcessingReport } from "../interfaces/processing.interface.js";
import { buildProcessingReport, ConcurrencyTracker, measureTask, startStopwatch } from "../utils/timing.js";

/**
 * Starts every task immediately, then waits for all of them.
 *
 * Total time ≈ the LONGEST task, because the waiting overlaps. Only valid when the
 * tasks are independent (no task needs another task's result).
 *
 * `measureTask` never rejects, so Promise.all cannot fail fast here: every task's
 * outcome (success or failure) is kept, in input order.
 */
export async function runInParallel<T>(
  tasks: readonly NamedTask<T>[],
  signal?: AbortSignal,
): Promise<ProcessingReport<T>> {
  const clock = startStopwatch();
  const tracker = new ConcurrencyTracker();

  // `.map` calls every task.run() right away, so all requests are in flight together.
  const outcomes = await Promise.all(
    tasks.map((task) => measureTask(task.name, () => task.run(signal), clock, tracker)),
  );

  return buildProcessingReport("parallel", outcomes, clock, tracker);
}
