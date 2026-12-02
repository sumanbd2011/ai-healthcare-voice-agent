import type { NamedTask, ProcessingReport, TaskOutcome } from "../interfaces/processing.interface.js";
import { buildProcessingReport, ConcurrencyTracker, measureTask, startStopwatch } from "../utils/timing.js";

/**
 * Runs tasks one after another: task 2 starts only after task 1 has finished.
 *
 * Total time ≈ the SUM of all task durations. This is required when a task needs
 * the previous task's output, but wasteful when tasks are independent.
 */
export async function runSequentially<T>(
  tasks: readonly NamedTask<T>[],
  signal?: AbortSignal,
): Promise<ProcessingReport<T>> {
  const clock = startStopwatch();
  const tracker = new ConcurrencyTracker();
  const outcomes: TaskOutcome<T>[] = [];

  for (const task of tasks) {
    // `await` inside the loop is what makes this sequential.
    outcomes.push(await measureTask(task.name, () => task.run(signal), clock, tracker));
  }

  return buildProcessingReport("sequential", outcomes, clock, tracker);
}
