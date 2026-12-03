import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { runInParallel } from "../../src/services/parallel-processing.service.js";
import { runSequentially } from "../../src/services/sequential-processing.service.js";
import { createIndependentRequestSpecs, toSimulatedTask } from "../../src/services/simulated-request.service.js";
import { withFakeTime } from "../helpers/fake-time.js";

// Fake time: every delay takes exactly its nominal duration, so timelines are exact.
const DELAYS = { patientProfile: 120, appointments: 80, clinicHours: 40 };
const SUM = DELAYS.patientProfile + DELAYS.appointments + DELAYS.clinicHours; // 240
const LONGEST = DELAYS.patientProfile; // 120

const createTasks = () => createIndependentRequestSpecs(DELAYS).map(toSimulatedTask);
const timeline = (report: Awaited<ReturnType<typeof runSequentially>>) =>
  report.outcomes.map((o) => [o.name, o.startedAtMs, o.endedAtMs]);

describe("Sequential processing", () => {
  it("takes exactly the SUM of the task delays", async () => {
    await withFakeTime(async (clock) => {
      const report = await clock.run(runSequentially(createTasks()));
      assert.equal(report.totalDurationMs, SUM);
      assert.equal(report.sumOfTaskDurationsMs, SUM);
    });
  });

  it("starts each task only after the previous one ended", async () => {
    await withFakeTime(async (clock) => {
      const report = await clock.run(runSequentially(createTasks()));
      assert.equal(report.peakConcurrency, 1);
      assert.deepEqual(timeline(report), [
        ["patientProfile", 0, 120],
        ["appointments", 120, 200],
        ["clinicHours", 200, 240],
      ]);
    });
  });

  it("records a failed task without losing the others", async () => {
    await withFakeTime(async (clock) => {
      const tasks = createIndependentRequestSpecs(DELAYS).map((spec, index) =>
        toSimulatedTask(index === 0 ? { ...spec, failWith: "profile service down" } : spec),
      );
      const report = await clock.run(runSequentially(tasks));
      assert.equal(report.rejectedCount, 1);
      assert.equal(report.fulfilledCount, 2);
      assert.deepEqual(
        report.outcomes.map((o) => o.status),
        ["rejected", "fulfilled", "fulfilled"],
      );
    });
  });
});

describe("Parallel processing", () => {
  it("takes exactly the LONGEST task delay, not the sum", async () => {
    await withFakeTime(async (clock) => {
      const report = await clock.run(runInParallel(createTasks()));
      assert.equal(report.totalDurationMs, LONGEST);
      assert.equal(report.sumOfTaskDurationsMs, SUM, "the same work, overlapped");
    });
  });

  it("runs every task at the same time and keeps input order", async () => {
    await withFakeTime(async (clock) => {
      const report = await clock.run(runInParallel(createTasks()));
      assert.equal(report.peakConcurrency, 3);
      assert.deepEqual(timeline(report), [
        ["patientProfile", 0, 120],
        ["appointments", 0, 80],
        ["clinicHours", 0, 40],
      ]);
    });
  });

  it("keeps successful results when one task fails", async () => {
    await withFakeTime(async (clock) => {
      const tasks = createIndependentRequestSpecs(DELAYS).map((spec) =>
        toSimulatedTask(spec.name === "appointments" ? { ...spec, failWith: "scheduling API returned 500" } : spec),
      );
      const report = await clock.run(runInParallel(tasks));
      const failed = report.outcomes.find((o) => o.name === "appointments");
      assert.equal(failed?.status, "rejected");
      assert.equal(failed?.status === "rejected" ? failed.error : undefined, "scheduling API returned 500");
      assert.equal(report.fulfilledCount, 2);
    });
  });
});

describe("Sequential vs parallel", () => {
  it("parallel finishes in half the time here (120 vs 240 ms), with identical results", async () => {
    await withFakeTime(async (clock) => {
      const sequential = await clock.run(runSequentially(createTasks()));
      const parallel = await clock.run(runInParallel(createTasks()));

      assert.equal(parallel.totalDurationMs * 2, sequential.totalDurationMs);
      const values = (report: typeof sequential) =>
        report.outcomes.map((o) => (o.status === "fulfilled" ? o.value : o.error));
      assert.deepEqual(values(parallel), values(sequential));
    });
  });
});
