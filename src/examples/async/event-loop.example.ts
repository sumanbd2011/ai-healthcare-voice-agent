/**
 * Topic: the Node.js event loop: call stack, microtasks, macrotasks and execution order.
 * Run: npm run examples:async -- event-loop
 *
 * Mental model
 * ------------
 *  CALL STACK        the function running right now. JavaScript runs ONE thing at a time.
 *  nextTick QUEUE    process.nextTick callbacks. Drained first whenever the stack empties.
 *  MICROTASK QUEUE   promise callbacks (.then / await continuations) and queueMicrotask.
 *                    Drained completely after the nextTick queue.
 *  MACROTASK QUEUES  one per event-loop phase, processed one phase at a time:
 *                      timers  → setTimeout / setInterval
 *                      poll    → I/O callbacks (network, files)
 *                      check   → setImmediate
 *                    After EVERY macrotask callback, Node drains nextTick + microtasks again.
 */

import { compareBlockingAndNonBlocking, traceEventLoopOrder } from "../../services/event-loop.service.js";

const log = (message: string): void => console.log(`  ${message}`);

/** Runs `schedule` from inside a timer callback, then resolves once everything it queued has run. */
function runInsideMacrotask(schedule: (done: () => void) => void): Promise<void> {
  return new Promise((resolve) => setTimeout(() => schedule(resolve), 0));
}

// ---------------------------------------------------------------------------
// 1. The call stack: last in, first out
// ---------------------------------------------------------------------------
function demoCallStack(): void {
  console.log("\n1) Call stack (synchronous, LIFO)");
  const checkInsurance = (): void => log("    checkInsurance runs (top of the stack)");
  const bookAppointment = (): void => {
    log("  bookAppointment starts");
    checkInsurance();
    log("  bookAppointment ends");
  };
  log("main starts");
  bookAppointment();
  log("main ends");
  // Expected: main starts → bookAppointment starts → checkInsurance runs → bookAppointment ends → main ends
}

// ---------------------------------------------------------------------------
// 2. Basic execution order
// ---------------------------------------------------------------------------
async function demoBasicOrder(): Promise<void> {
  console.log("\n2) Basic execution order (scheduled from inside a setTimeout callback)");
  await runInsideMacrotask((done) => {
    log("A. sync start");
    setTimeout(() => {
      log("F. setTimeout 0      (timers phase, next loop iteration)");
      done();
    }, 0);
    setImmediate(() => log("E. setImmediate      (check phase, same iteration)"));
    Promise.resolve().then(() => log("C. Promise.then      (microtask)"));
    queueMicrotask(() => log("D. queueMicrotask    (microtask)"));
    process.nextTick(() => log("B2. process.nextTick (nextTick queue)"));
    log("B. sync end");
  });
  // Expected output (A → B → B2 → C → D → E → F):
  //   A. sync start
  //   B. sync end
  //   B2. process.nextTick (nextTick queue)
  //   C. Promise.then      (microtask)
  //   D. queueMicrotask    (microtask)
  //   E. setImmediate      (check phase, same iteration)
  //   F. setTimeout 0      (timers phase, next loop iteration)
  //
  // Why E before F? We are inside the timers phase. The loop moves on to the check
  // phase (setImmediate) before it comes back round to timers. From the main module the
  // setTimeout-vs-setImmediate order is NOT guaranteed; from an I/O or timer callback it is.
}

// ---------------------------------------------------------------------------
// 3. Microtasks run to exhaustion before any macrotask
// ---------------------------------------------------------------------------
async function demoMicrotasksFirst(): Promise<void> {
  console.log("\n3) A whole promise chain finishes before a setTimeout(0) queued earlier");
  await runInsideMacrotask((done) => {
    setTimeout(() => {
      log("setTimeout 0 finally runs");
      done();
    }, 0);
    Promise.resolve(1)
      .then((n) => {
        log(`then #${n}`);
        return n + 1;
      })
      .then((n) => {
        log(`then #${n}`);
        return n + 1;
      })
      .then((n) => log(`then #${n}`));
  });
  // Expected: then #1 → then #2 → then #3 → setTimeout 0 finally runs
  // Lesson: an endless microtask loop would starve timers and I/O forever.
}

// ---------------------------------------------------------------------------
// 4. Full trace including nested scheduling (shared with the API and tests)
// ---------------------------------------------------------------------------
async function demoFullTrace(): Promise<void> {
  console.log("\n4) Full trace (scheduled from an fs I/O callback)");
  const steps = await traceEventLoopOrder();
  steps.forEach((s) => log(`${String(s.step).padStart(2)}. ${s.label.padEnd(42)} [${s.queue}]`));
  // Expected:
  //   1. synchronous code starts                   [call stack]
  //   2. synchronous code ends                     [call stack]
  //   3. process.nextTick callback                 [nextTick queue]
  //   4. Promise.then callback                     [microtask queue]
  //   5. queueMicrotask callback                   [microtask queue]
  //   6. promise queued inside a nextTick callback [microtask queue]
  //   7. nextTick queued inside a promise callback [nextTick queue]
  //   8. setImmediate callback                     [check phase (setImmediate)]
  //   9. setTimeout(0) callback                    [timers phase (setTimeout)]
  //
  // Step 7 is subtle: once Node starts draining the microtask queue it finishes it,
  // so a nextTick queued from a promise waits until the microtask queue is empty.
}

// ---------------------------------------------------------------------------
// 5. Blocking the event loop
// ---------------------------------------------------------------------------
async function demoBlocking(): Promise<void> {
  console.log("\n5) Blocking vs non-blocking for 100 ms");
  const result = await compareBlockingAndNonBlocking(100);
  log(`setTimeout(0) while awaiting a 100 ms delay  → fired after ~${result.nonBlockingActualDelayMs} ms`);
  log(`setTimeout(0) while running 100 ms of CPU work → fired after ~${result.blockingActualDelayMs} ms`);
  // Expected: non-blocking ≈ 1–15 ms (timer granularity), blocking ≈ 100 ms.
  // In a voice agent, 100 ms of blocking = 100 ms of silence or choppy audio for EVERY caller.
}

// Note on ES modules: top-level code in an ES module runs inside a microtask, so
// at the TOP LEVEL of a .ts/.mjs file, Promise.then can run BEFORE process.nextTick.
// That's why these demos schedule work from inside a timer or I/O callback.

export async function runEventLoopExample(): Promise<void> {
  demoCallStack();
  await demoBasicOrder();
  await demoMicrotasksFirst();
  await demoFullTrace();
  await demoBlocking();
}
