/** Rejection reason used when an operation exceeds its time budget. */
export class TimeoutError extends Error {
  override readonly name = "TimeoutError";
  readonly timeoutMs: number;

  constructor(timeoutMs: number, message = `Operation timed out after ${timeoutMs}ms`) {
    super(message);
    this.timeoutMs = timeoutMs;
  }
}

export function isTimeoutError(error: unknown): error is TimeoutError {
  return error instanceof TimeoutError;
}

/** True for the error Node/web APIs reject with when an AbortSignal fires (e.g. a cancelled delay or fetch). */
export function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
}

/** The same error Node's timers/promises rejects with when its signal aborts. */
function createAbortError(reason: unknown): Error {
  const error = new Error("The operation was aborted", { cause: reason });
  error.name = "AbortError";
  return Object.assign(error, { code: "ABORT_ERR" });
}

/**
 * Promise-based delay that can be cancelled.
 * If `signal` aborts first, the promise rejects with an AbortError and the timer is cleared.
 *
 * Built on the global `setTimeout` (not `node:timers/promises`) so tests can control
 * time with `node:test` mock timers instead of waiting for real milliseconds.
 */
export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError(signal.reason));

  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(createAbortError(signal?.reason));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Settles with `promise`, but rejects with `signal.reason` as soon as `signal` aborts.
 * Guarantees the caller stops waiting even if the underlying work ignores the signal.
 */
export function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    // Still observe `promise` so a later rejection is not reported as unhandled.
    promise.catch(() => undefined);
    return Promise.reject(signal.reason);
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });

    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Waits at most `timeoutMs` for `promise`, otherwise rejects with TimeoutError.
 *
 * LIMITATION: this only stops *waiting*. The original operation keeps running in the
 * background because a plain Promise cannot be cancelled. Prefer `runWithTimeout`
 * when the operation accepts an AbortSignal.
 */
export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message?: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(timeoutMs, message)), timeoutMs);
  });

  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer); // don't leave a pending timer behind when `promise` wins
  }
}

export interface DeadlineOptions {
  /** A parent signal (e.g. "caller hung up"). Aborting it also aborts the deadline signal. */
  signal?: AbortSignal;
  message?: string;
}

export interface Deadline {
  /** Aborts with a TimeoutError after `timeoutMs`, or with the parent's reason if the parent aborts first. */
  signal: AbortSignal;
  /** Clears the timer and detaches from the parent. Always call it (e.g. in `finally`). */
  dispose: () => void;
}

/**
 * Creates an AbortSignal with a time budget that is also linked to a parent signal.
 * Similar to `AbortSignal.any([parent, AbortSignal.timeout(ms)])`, but the timer can be
 * cleared early and the abort reason is a TimeoutError.
 */
export function createDeadline(timeoutMs: number, { signal: parentSignal, message }: DeadlineOptions = {}): Deadline {
  const controller = new AbortController();
  if (parentSignal?.aborted) {
    controller.abort(parentSignal.reason);
    return { signal: controller.signal, dispose: () => undefined };
  }

  const timer = setTimeout(() => controller.abort(new TimeoutError(timeoutMs, message)), timeoutMs);
  const onParentAbort = (): void => controller.abort(parentSignal?.reason);
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });

  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
}

/**
 * Runs `task` with a time budget AND real cancellation: the task receives an AbortSignal
 * that fires on timeout (reason: TimeoutError) or when the parent signal aborts.
 */
export async function runWithTimeout<T>(
  task: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  options: DeadlineOptions = {},
): Promise<T> {
  if (options.signal?.aborted) throw options.signal.reason;

  const deadline = createDeadline(timeoutMs, options);
  try {
    return await raceWithSignal(task(deadline.signal), deadline.signal);
  } finally {
    deadline.dispose();
  }
}
