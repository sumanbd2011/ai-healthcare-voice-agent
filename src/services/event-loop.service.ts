import { stat } from "node:fs";

import { delay } from "../utils/async.js";
import { roundMs } from "../utils/timing.js";

export type EventLoopQueue =
  | "call stack"
  | "nextTick queue"
  | "microtask queue"
  | "check phase (setImmediate)"
  | "timers phase (setTimeout)";

export interface EventLoopStep {
  step: number;
  label: string;
  queue: EventLoopQueue;
}

/**
 * Schedules callbacks on every queue and records the order they actually run in.
 *
 * Scheduling happens inside an I/O callback (fs.stat) on purpose: from there, Node
 * always runs setImmediate (check phase) before setTimeout(0) (next timers phase).
 * From the main module that order is NOT guaranteed.
 *
 * Expected order:
 *  1. synchronous code (call stack) runs to completion first
 *  2. process.nextTick callbacks
 *  3. promise microtasks (including ones queued while draining)
 *  4. a nextTick queued from inside a microtask runs after the microtask queue drains
 *  5. setImmediate (check phase)
 *  6. setTimeout 0 (timers phase of the next loop iteration)
 */
export function traceEventLoopOrder(): Promise<EventLoopStep[]> {
  return new Promise((resolve, reject) => {
    stat(process.cwd(), (statError) => {
      if (statError) {
        reject(statError);
        return;
      }

      const steps: EventLoopStep[] = [];
      const record = (label: string, queue: EventLoopQueue): void => {
        steps.push({ step: steps.length + 1, label, queue });
      };

      record("synchronous code starts", "call stack");

      setTimeout(() => {
        record("setTimeout(0) callback", "timers phase (setTimeout)");
        resolve(steps); // the last callback to run, so the trace is complete
      }, 0);

      setImmediate(() => record("setImmediate callback", "check phase (setImmediate)"));

      Promise.resolve().then(() => {
        record("Promise.then callback", "microtask queue");
        process.nextTick(() => record("nextTick queued inside a promise callback", "nextTick queue"));
      });

      queueMicrotask(() => record("queueMicrotask callback", "microtask queue"));

      process.nextTick(() => {
        record("process.nextTick callback", "nextTick queue");
        Promise.resolve().then(() => record("promise queued inside a nextTick callback", "microtask queue"));
      });

      record("synchronous code ends", "call stack");
    });
  });
}

export interface BlockingComparison {
  timerRequestedDelayMs: number;
  /** Timer delay while the event loop waited asynchronously (non-blocking). */
  nonBlockingActualDelayMs: number;
  /** Timer delay while the thread was busy with synchronous CPU work. */
  blockingActualDelayMs: number;
  blockedForMs: number;
}

/** Busy-waits: keeps the call stack occupied so the event loop cannot run anything else. */
function blockSynchronously(ms: number): void {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // intentionally empty: simulates CPU-heavy synchronous work
  }
}

/** Measures how late a setTimeout(0) fires when `fn` runs between scheduling and the next tick. */
async function measureTimerDelay(fn: () => Promise<void> | void): Promise<number> {
  const scheduledAt = performance.now();
  const timerFired = new Promise<number>((resolve) => {
    setTimeout(() => resolve(performance.now() - scheduledAt), 0);
  });
  await fn();
  return roundMs(await timerFired);
}

/**
 * Shows why blocking the event loop is dangerous for real-time systems.
 * A 0 ms timer fires almost immediately while we `await` a delay, but waits the
 * whole duration when synchronous code hogs the thread.
 */
export async function compareBlockingAndNonBlocking(blockMs = 50): Promise<BlockingComparison> {
  const nonBlockingActualDelayMs = await measureTimerDelay(() => delay(blockMs));
  const blockingActualDelayMs = await measureTimerDelay(() => blockSynchronously(blockMs));

  return {
    timerRequestedDelayMs: 0,
    nonBlockingActualDelayMs,
    blockingActualDelayMs,
    blockedForMs: blockMs,
  };
}
