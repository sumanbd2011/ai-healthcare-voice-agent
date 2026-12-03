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
import { withFakeTime } from "../helpers/fake-time.js";

// Fake time: "elapsed" below is exact virtual milliseconds, so the tests can assert
// precisely WHEN something settled (e.g. at the timeout, not after the slow task).

describe("delay", () => {
  it("resolves after exactly the requested time, not before", async () => {
    await withFakeTime(async (clock) => {
      let resolved = false;
      void delay(30).then(() => (resolved = true));
      await clock.advance(29);
      assert.equal(resolved, false, "still pending at 29 ms");
      await clock.advance(1);
      assert.equal(resolved, true, "resolved at 30 ms");
    });
  });

  it("rejects with an AbortError as soon as the signal aborts", async () => {
    await withFakeTime(async (clock) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 20);

      await assert.rejects(clock.run(delay(1_000, controller.signal)), (error: unknown) => isAbortError(error));
      assert.equal(clock.now, 20, "should not wait for the full delay");
    });
  });

  it("rejects immediately for an already-aborted signal", async () => {
    await assert.rejects(delay(1_000, AbortSignal.abort()), (error: unknown) => isAbortError(error));
  });
});

describe("withTimeout (Promise.race)", () => {
  it("resolves with the value when the promise is fast enough", async () => {
    await withFakeTime(async (clock) => {
      assert.equal(await clock.run(withTimeout(delay(10).then(() => "ok"), 200)), "ok");
      assert.equal(clock.now, 10);
    });
  });

  it("rejects with TimeoutError when the promise is too slow", async () => {
    await withFakeTime(async (clock) => {
      await assert.rejects(clock.run(withTimeout(delay(500), 30)), (error: unknown) => {
        assert.ok(error instanceof TimeoutError);
        assert.equal(error.timeoutMs, 30);
        return true;
      });
      assert.equal(clock.now, 30, "gave up at the timeout, not after 500 ms");
    });
  });

  it("propagates the original rejection when it happens before the timeout", async () => {
    await assert.rejects(withTimeout(Promise.reject(new Error("boom")), 200), /boom/);
  });
});

describe("runWithTimeout (real cancellation)", () => {
  it("aborts the task's signal with a TimeoutError on timeout", async () => {
    await withFakeTime(async (clock) => {
      let taskSignal: AbortSignal | undefined;
      await assert.rejects(
        clock.run(
          runWithTimeout((signal) => {
            taskSignal = signal;
            return delay(1_000, signal);
          }, 30),
        ),
        (error: unknown) => isTimeoutError(error),
      );
      assert.equal(clock.now, 30);
      assert.equal(taskSignal?.aborted, true);
      assert.ok(isTimeoutError(taskSignal?.reason));
    });
  });

  it("stops waiting even if the task ignores its signal", async () => {
    await withFakeTime(async (clock) => {
      await assert.rejects(clock.run(runWithTimeout(() => delay(300), 30)), TimeoutError);
      assert.equal(clock.now, 30);
    });
  });

  it("cancels the task when the parent signal aborts, with the parent's reason", async () => {
    await withFakeTime(async (clock) => {
      const parent = new AbortController();
      setTimeout(() => parent.abort(new Error("caller hung up")), 20);
      await assert.rejects(
        clock.run(runWithTimeout((signal) => delay(1_000, signal), 5_000, { signal: parent.signal })),
        /caller hung up/,
      );
      assert.equal(clock.now, 20);
    });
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
    await withFakeTime(async (clock) => {
      assert.equal(await clock.run(runWithTimeout((signal) => delay(10, signal).then(() => 42), 500)), 42);
    });
  });
});

describe("createDeadline and raceWithSignal", () => {
  it("dispose() clears the timer so the deadline never fires", async () => {
    await withFakeTime(async (clock) => {
      const deadline = createDeadline(20);
      deadline.dispose();
      await clock.advance(50);
      assert.equal(deadline.signal.aborted, false);
    });
  });

  it("without dispose() the deadline fires at exactly timeoutMs", async () => {
    await withFakeTime(async (clock) => {
      const deadline = createDeadline(20);
      await clock.advance(19);
      assert.equal(deadline.signal.aborted, false);
      await clock.advance(1);
      assert.ok(isTimeoutError(deadline.signal.reason));
    });
  });

  it("raceWithSignal rejects immediately for an already-aborted signal", async () => {
    await withFakeTime(async () => {
      await assert.rejects(raceWithSignal(delay(50), AbortSignal.abort(new Error("stop"))), /stop/);
    });
  });
});
