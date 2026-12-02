import type { NamedTask, ProcessingReport, TaskOutcome } from "../interfaces/processing.interface.js";
import { getErrorMessage } from "../utils/error-message.js";
import { buildProcessingReport, ConcurrencyTracker, measureTask, startStopwatch } from "../utils/timing.js";

export interface ConcurrencyLimiterStats {
  maxConcurrency: number;
  active: number;
  pending: number;
  peakActive: number;
  completed: number;
  failed: number;
}

interface QueuedJob {
  start: () => void;
  cancel: (reason: unknown) => void;
}

/**
 * Runs async tasks with at most `maxConcurrency` in flight; the rest wait in a FIFO queue.
 *
 * Why: starting everything at once (Promise.all) can overload a provider and trigger
 * rate limits (HTTP 429), or exhaust memory/sockets. A limiter keeps the speed benefit
 * of concurrency while capping the load.
 *
 * Each `run()` call returns a promise for that task's own result, so rejections reach
 * the caller and one failing task never stops the others.
 */
export class ConcurrencyLimiter {
  readonly maxConcurrency: number;
  private readonly queue: QueuedJob[] = [];
  private activeCount = 0;
  private peakActiveCount = 0;
  private completedCount = 0;
  private failedCount = 0;
  private idleWaiters: Array<() => void> = [];

  constructor(maxConcurrency: number) {
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new RangeError(`maxConcurrency must be a positive integer, received ${maxConcurrency}`);
    }
    this.maxConcurrency = maxConcurrency;
  }

  /**
   * Schedules `task`. If `signal` aborts while the task is still queued, it is removed
   * from the queue and the returned promise rejects with `signal.reason`.
   * (Once started, cancelling is the task's own job — pass the signal into it.)
   */
  run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);

    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => job.cancel(signal?.reason);

      const job: QueuedJob = {
        start: () => {
          signal?.removeEventListener("abort", onAbort);
          this.activeCount += 1;
          this.peakActiveCount = Math.max(this.peakActiveCount, this.activeCount);

          // `new Promise(r => r(task()))` also converts a synchronous throw into a rejection.
          new Promise<T>((innerResolve) => innerResolve(task()))
            .then(
              (value) => {
                this.completedCount += 1;
                resolve(value);
              },
              (error: unknown) => {
                this.failedCount += 1;
                reject(error);
              },
            )
            .finally(() => {
              this.activeCount -= 1;
              this.startNext();
            });
        },
        cancel: (reason) => {
          const index = this.queue.indexOf(job);
          if (index !== -1) {
            this.queue.splice(index, 1);
            reject(reason);
            this.notifyIfIdle();
          }
        },
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(job);
      this.startNext();
    });
  }

  /** Resolves when nothing is running and nothing is queued. */
  onIdle(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  get stats(): ConcurrencyLimiterStats {
    return {
      maxConcurrency: this.maxConcurrency,
      active: this.activeCount,
      pending: this.queue.length,
      peakActive: this.peakActiveCount,
      completed: this.completedCount,
      failed: this.failedCount,
    };
  }

  private startNext(): void {
    while (this.activeCount < this.maxConcurrency) {
      const next = this.queue.shift();
      if (next === undefined) break;
      next.start();
    }
    this.notifyIfIdle();
  }

  private isIdle(): boolean {
    return this.activeCount === 0 && this.queue.length === 0;
  }

  private notifyIfIdle(): void {
    if (!this.isIdle()) return;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    waiters.forEach((resolve) => resolve());
  }
}

/**
 * Runs `tasks` with at most `maxConcurrency` at a time and reports every outcome
 * (fulfilled or rejected) in input order. Never rejects.
 */
export async function runWithConcurrencyLimit<T>(
  tasks: readonly NamedTask<T>[],
  maxConcurrency: number,
  signal?: AbortSignal,
): Promise<ProcessingReport<T>> {
  const limiter = new ConcurrencyLimiter(maxConcurrency);
  const clock = startStopwatch();
  const tracker = new ConcurrencyTracker();

  const outcomes = await Promise.all(
    tasks.map((task) =>
      // Measuring *inside* the limiter means timings start when the task actually runs,
      // not when it was queued. measureTask never rejects; only a cancelled queued job can.
      limiter
        .run(() => measureTask(task.name, () => task.run(signal), clock, tracker), signal)
        .catch((reason: unknown): TaskOutcome<T> => {
          const now = clock.elapsed();
          return {
            name: task.name,
            status: "rejected",
            error: `Cancelled before starting: ${getErrorMessage(reason)}`,
            startedAtMs: now,
            endedAtMs: now,
            durationMs: 0,
          };
        }),
    ),
  );

  return buildProcessingReport("limited", outcomes, clock, tracker);
}
