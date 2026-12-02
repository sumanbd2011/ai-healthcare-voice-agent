import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createDeadline,
  delay,
  isAbortError,
  isTimeoutError,
  raceWithSignal,
  runWithTimeout,
  TimeoutError,
  withTimeout,
} from "../../src/utils/async.js";
import { startStopwatch } from "../../src/utils/timing.js";
import { TIMER_TOLERANCE_MS } from "../helpers/timing.js";

describe("delay", () => {
  it("resolves after the requested time", async () => {
    const sw = startStopwatch();
    await delay(30);
    assert.ok(sw.elapsed() >= 25);
  });

  it("rejects with an AbortError as soon as the signal aborts", async () => {
    const controller = new AbortController();
    const sw = startStopwatch();
    setTimeout(() => controller.abort(), 20);

    await assert.rejects(delay(1_000, controller.signal), (error: unknown) => isAbortError(error));
    assert.ok(sw.elapsed() < 20 + TIMER_TOLERANCE_MS, "should not wait for the full delay");
  });
});

describe("withTimeout (Promise.race)", () => {
  it("resolves with the value when the promise is fast enough", async () => {
    assert.equal(await withTimeout(delay(10).then(() => "ok"), 200), "ok");
  });

  it("rejects with TimeoutError when the promise is too slow", async () => {
    const sw = startStopwatch();
    await assert.rejects(withTimeout(delay(500), 30), (error: unknown) => {
      assert.ok(error instanceof TimeoutError);
      assert.equal(error.timeoutMs, 30);
      return true;
    });
    assert.ok(sw.elapsed() < 30 + TIMER_TOLERANCE_MS);
  });

  it("propagates the original rejection when it happens before the timeout", async () => {
    await assert.rejects(withTimeout(Promise.reject(new Error("boom")), 200), /boom/);
  });
});

describe("runWithTimeout (real cancellation)", () => {
  it("aborts the task's signal with a TimeoutError on timeout", async () => {
    let taskSignal: AbortSignal | undefined;
    await assert.rejects(
      runWithTimeout((signal) => {
        taskSignal = signal;
        return delay(1_000, signal);
      }, 30),
      (error: unknown) => isTimeoutError(error),
    );
    assert.equal(taskSignal?.aborted, true);
    assert.ok(isTimeoutError(taskSignal?.reason));
  });

  it("stops waiting even if the task ignores its signal", async () => {
    const sw = startStopwatch();
    await assert.rejects(runWithTimeout(() => delay(300), 30), TimeoutError);
    assert.ok(sw.elapsed() < 30 + TIMER_TOLERANCE_MS);
  });

  it("cancels the task when the parent signal aborts, with the parent's reason", async () => {
    const parent = new AbortController();
    setTimeout(() => parent.abort(new Error("caller hung up")), 20);
    await assert.rejects(
      runWithTimeout((signal) => delay(1_000, signal), 5_000, { signal: parent.signal }),
      /caller hung up/,
    );
  });

  it("rejects immediately if the parent signal is already aborted", async () => {
    let started = false;
    await assert.rejects(
      runWithTimeout(
        async () => {
          started = true;
        },
        1_000,
        { signal: AbortSignal.abort(new Error("already cancelled")) },
      ),
      /already cancelled/,
    );
    assert.equal(started, false);
  });

  it("returns the value when the task finishes in time", async () => {
    assert.equal(await runWithTimeout((signal) => delay(10, signal).then(() => 42), 500), 42);
  });
});

describe("createDeadline and raceWithSignal", () => {
  it("dispose() clears the timer so the deadline never fires", async () => {
    const deadline = createDeadline(20);
    deadline.dispose();
    await delay(50);
    assert.equal(deadline.signal.aborted, false);
  });

  it("raceWithSignal rejects immediately for an already-aborted signal", async () => {
    await assert.rejects(raceWithSignal(delay(50), AbortSignal.abort(new Error("stop"))), /stop/);
  });
});
