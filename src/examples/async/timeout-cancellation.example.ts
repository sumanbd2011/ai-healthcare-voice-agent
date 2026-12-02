/**
 * Topic: timeouts, AbortController and AbortSignal.
 * Run: npm run examples:async -- timeout-cancellation
 *
 * A Promise has no "cancel" button. Cancellation in JavaScript is COOPERATIVE:
 *   1. The caller creates an AbortController.
 *   2. It passes `controller.signal` (an AbortSignal) into the async operation.
 *   3. The operation listens to the signal and stops itself when it fires.
 *   4. The caller calls `controller.abort(reason)` when the work is no longer needed.
 * fetch(), timers/promises, streams and most SDKs (OpenAI, Deepgram...) accept a signal.
 */

import { ConcurrencyLimiter } from "../../services/concurrency.service.js";
import { delay, isAbortError, runWithTimeout, withTimeout } from "../../utils/async.js";
import { getErrorMessage } from "../../utils/error-message.js";
import { startStopwatch } from "../../utils/timing.js";

const log = (message: string): void => console.log(`  ${message}`);

/** A slow operation that honours an AbortSignal and reports whether it ran to the end. */
async function slowOperation(ms: number, signal?: AbortSignal): Promise<string> {
  await delay(ms, signal);
  return `finished after ${ms} ms`;
}

// ---------------------------------------------------------------------------
// 1. Timeout with Promise.race: stops WAITING, not the work
// ---------------------------------------------------------------------------
async function demoPromiseTimeout(): Promise<void> {
  console.log("\n1) withTimeout (Promise.race): stops waiting, work continues");
  let workFinished = false;
  const work = slowOperation(200).then((result) => {
    workFinished = true;
    return result;
  });

  try {
    await withTimeout(work, 50);
  } catch (error: unknown) {
    log(`caller gave up: ${getErrorMessage(error)}`);
  }
  await work; // wait to observe what happened to the underlying work
  log(`underlying work still ran to completion: ${workFinished}  ← wasted effort`);
}

// ---------------------------------------------------------------------------
// 2. Timeout with cancellation: stops the work too
// ---------------------------------------------------------------------------
async function demoTimeoutWithCancellation(): Promise<void> {
  console.log("\n2) runWithTimeout: the task receives a signal and is really cancelled");
  const sw = startStopwatch();
  let observedAbort = false;
  try {
    await runWithTimeout(async (signal) => {
      signal.addEventListener("abort", () => (observedAbort = true));
      return slowOperation(200, signal);
    }, 50);
  } catch (error: unknown) {
    log(`rejected with ${error instanceof Error ? error.name : "?"} after ${sw.elapsed()} ms`);
  }
  log(`task saw the abort and stopped its timer: ${observedAbort}`);
}

// ---------------------------------------------------------------------------
// 3. Manual cancellation with AbortController
// ---------------------------------------------------------------------------
async function demoManualAbort(): Promise<void> {
  console.log("\n3) AbortController: cancel when the caller hangs up");
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error("Caller hung up")), 60);

  try {
    await slowOperation(500, controller.signal);
  } catch (error: unknown) {
    log(`isAbortError = ${isAbortError(error)}; signal.reason = "${getErrorMessage(controller.signal.reason)}"`);
  }
  log(`signal.aborted = ${controller.signal.aborted}`);
}

// ---------------------------------------------------------------------------
// 4. Built-in helpers: AbortSignal.timeout and AbortSignal.any
// ---------------------------------------------------------------------------
async function demoBuiltInSignals(): Promise<void> {
  console.log("\n4) AbortSignal.timeout() and AbortSignal.any()");

  try {
    await slowOperation(500, AbortSignal.timeout(50));
  } catch (error: unknown) {
    log(`AbortSignal.timeout(50) → ${error instanceof Error ? error.name : "?"}`);
  }

  // Combine: abort on user cancel OR after 1 second, whichever happens first.
  const userCancel = new AbortController();
  const combined = AbortSignal.any([userCancel.signal, AbortSignal.timeout(1_000)]);
  setTimeout(() => userCancel.abort(new Error("User pressed cancel")), 40);
  try {
    await slowOperation(500, combined);
  } catch {
    log(`AbortSignal.any → aborted because: "${getErrorMessage(combined.reason)}"`);
  }
}

// ---------------------------------------------------------------------------
// 5. Cancelling queued work in a concurrency limiter
// ---------------------------------------------------------------------------
async function demoCancelQueuedWork(): Promise<void> {
  console.log("\n5) Cancelling tasks that are still waiting in a limiter queue");
  const limiter = new ConcurrencyLimiter(1);
  const controller = new AbortController();

  const running = limiter.run(() => slowOperation(80));
  const queued = limiter.run(() => slowOperation(80), controller.signal);
  controller.abort(new Error("No longer needed"));

  const [first, second] = await Promise.allSettled([running, queued]);
  log(`running task: ${first.status}`);
  log(`queued task:  ${second.status} (${second.status === "rejected" ? getErrorMessage(second.reason) : "?"})`);
}

export async function runTimeoutCancellationExample(): Promise<void> {
  await demoPromiseTimeout();
  await demoTimeoutWithCancellation();
  await demoManualAbort();
  await demoBuiltInSignals();
  await demoCancelQueuedWork();
}
