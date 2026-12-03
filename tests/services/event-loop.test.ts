import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { compareBlockingAndNonBlocking, traceEventLoopOrder } from "../../src/services/event-loop.service.js";

describe("Event loop execution order", () => {
  it("runs sync code, then nextTick, then microtasks, then setImmediate, then setTimeout", async () => {
    const steps = await traceEventLoopOrder();
    assert.deepEqual(
      steps.map((s) => s.label),
      [
        "synchronous code starts",
        "synchronous code ends",
        "process.nextTick callback",
        "Promise.then callback",
        "queueMicrotask callback",
        "promise queued inside a nextTick callback",
        "nextTick queued inside a promise callback",
        "setImmediate callback",
        "setTimeout(0) callback",
      ],
    );
  });

  it("is deterministic across repeated runs", async () => {
    const first = (await traceEventLoopOrder()).map((s) => s.label);
    for (let i = 0; i < 5; i++) {
      assert.deepEqual((await traceEventLoopOrder()).map((s) => s.label), first);
    }
  });
});

// Real timing smoke test: blocking the event loop is a real-CPU phenomenon that fake
// timers cannot simulate. The blocking bound is physically guaranteed (the busy loop
// itself measures 150 ms); the non-blocking side gets a 75 ms margin for a busy machine.
describe("Blocking the event loop (real timing smoke)", () => {
  it("delays a 0 ms timer by the full blocking time, but not while awaiting", async () => {
    const result = await compareBlockingAndNonBlocking(150);
    assert.ok(result.blockingActualDelayMs >= 148, `blocking delay ${result.blockingActualDelayMs}`);
    assert.ok(
      result.nonBlockingActualDelayMs < result.blockingActualDelayMs / 2,
      `non-blocking ${result.nonBlockingActualDelayMs} vs blocking ${result.blockingActualDelayMs}`,
    );
  });
});
