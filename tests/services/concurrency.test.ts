import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ConcurrencyLimiter, runWithConcurrencyLimit } from "../../src/services/concurrency.service.js";
import { toSimulatedTask } from "../../src/services/simulated-request.service.js";
import { delay } from "../../src/utils/async.js";
import { withFakeTime } from "../helpers/fake-time.js";

// All tests run on fake time: delays take exactly their nominal duration and no real
// milliseconds pass, so the assertions below are exact and immune to machine load.

describe("ConcurrencyLimiter", () => {
  it("rejects an invalid maxConcurrency", () => {
    assert.throws(() => new ConcurrencyLimiter(0), RangeError);
    assert.throws(() => new ConcurrencyLimiter(1.5), RangeError);
  });

  it("never runs more than maxConcurrency tasks at once", async () => {
    await withFakeTime(async (clock) => {
      const limiter = new ConcurrencyLimiter(3);
      let active = 0;
      let observedPeak = 0;

      await clock.run(
        Promise.all(
          Array.from({ length: 10 }, (_unused, index) =>
            limiter.run(async () => {
              active += 1;
              observedPeak = Math.max(observedPeak, active);
              await delay(10 + (index % 4) * 5);
              active -= 1;
            }),
          ),
        ),
      );

      assert.equal(observedPeak, 3);
      assert.equal(limiter.stats.peakActive, 3);
      assert.equal(limiter.stats.completed, 10);
      assert.equal(limiter.stats.active, 0);
      assert.equal(limiter.stats.pending, 0);
    });
  });

  it("queues pending tasks and starts them in FIFO order, one slot at a time", async () => {
    await withFakeTime(async (clock) => {
      const limiter = new ConcurrencyLimiter(1);
      const started: [number, number][] = [];
      await clock.run(
        Promise.all(
          [1, 2, 3, 4].map((n) =>
            limiter.run(async () => {
              started.push([n, clock.now]);
              await delay(5);
            }),
          ),
        ),
      );
      assert.deepEqual(started, [
        [1, 0],
        [2, 5],
        [3, 10],
        [4, 15],
      ]);
    });
  });

  it("returns each task's own result and doesn't lose any", async () => {
    await withFakeTime(async (clock) => {
      const limiter = new ConcurrencyLimiter(2);
      const results = await clock.run(
        Promise.all([30, 10, 20, 5].map((ms, index) => limiter.run(() => delay(ms).then(() => index)))),
      );
      assert.deepEqual(results, [0, 1, 2, 3]);
    });
  });

  it("propagates a rejection to its caller and keeps processing other tasks", async () => {
    await withFakeTime(async (clock) => {
      const limiter = new ConcurrencyLimiter(2);
      const results = await clock.run(
        Promise.allSettled([
          limiter.run(() => delay(10).then(() => "a")),
          limiter.run(() => Promise.reject(new Error("b failed"))),
          limiter.run(() => {
            throw new Error("c threw synchronously");
          }),
          limiter.run(() => delay(10).then(() => "d")),
        ]),
      );

      assert.deepEqual(
        results.map((r) => r.status),
        ["fulfilled", "rejected", "rejected", "fulfilled"],
      );
      assert.equal(limiter.stats.completed, 2);
      assert.equal(limiter.stats.failed, 2);
    });
  });

  it("removes a queued task when its signal aborts, without running it", async () => {
    await withFakeTime(async (clock) => {
      const limiter = new ConcurrencyLimiter(1);
      const controller = new AbortController();
      let queuedTaskRan = false;

      const running = limiter.run(() => delay(30));
      const queued = limiter.run(async () => {
        queuedTaskRan = true;
      }, controller.signal);
      controller.abort(new Error("no longer needed"));

      await assert.rejects(queued, /no longer needed/);
      assert.equal(clock.now, 0, "rejected immediately, not after the running task");
      await clock.run(running);
      assert.equal(queuedTaskRan, false);
      assert.equal(limiter.stats.pending, 0);
    });
  });

  it("onIdle resolves only after all queued and running tasks finish", async () => {
    await withFakeTime(async (clock) => {
      const limiter = new ConcurrencyLimiter(2);
      let finished = 0;
      for (let i = 0; i < 5; i++) {
        void limiter.run(() => delay(10).then(() => (finished += 1)));
      }
      await clock.run(limiter.onIdle());
      assert.equal(finished, 5);
      assert.equal(clock.now, 30, "5 tasks / 2 slots = 3 rounds of 10 ms");
    });
  });
});

describe("runWithConcurrencyLimit", () => {
  const tasks = Array.from({ length: 6 }, (_unused, index) =>
    toSimulatedTask({
      name: `task-${index + 1}`,
      delayMs: 40,
      result: index,
      ...(index === 2 ? { failWith: "task-3 failed" } : {}),
    }),
  );

  it("limits concurrency, keeps every outcome in input order and reports the failure", async () => {
    await withFakeTime(async (clock) => {
      const report = await clock.run(runWithConcurrencyLimit(tasks, 2));
      assert.equal(report.mode, "limited");
      assert.equal(report.peakConcurrency, 2);
      assert.deepEqual(
        report.outcomes.map((o) => o.name),
        tasks.map((t) => t.name),
      );
      assert.equal(report.fulfilledCount, 5);
      assert.equal(report.rejectedCount, 1);
      // 6 tasks / 2 slots = exactly 3 rounds of 40 ms
      assert.equal(report.totalDurationMs, 120);
    });
  });

  it("measures each task from when it started, not when it was queued", async () => {
    await withFakeTime(async (clock) => {
      const report = await clock.run(runWithConcurrencyLimit(tasks, 2));
      report.outcomes.forEach((o) => assert.equal(o.durationMs, 40, `${o.name} took ${o.durationMs} ms`));
      assert.deepEqual(
        report.outcomes.map((o) => o.startedAtMs),
        [0, 0, 40, 40, 80, 80],
        "two tasks per 40 ms round",
      );
    });
  });
});
