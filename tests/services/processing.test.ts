import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { runInParallel } from "../../src/services/parallel-processing.service.js";
import { runSequentially } from "../../src/services/sequential-processing.service.js";
import { createIndependentRequestSpecs, toSimulatedTask } from "../../src/services/simulated-request.service.js";
import { EARLY_FIRE_TOLERANCE_MS, TIMER_TOLERANCE_MS } from "../helpers/timing.js";

const DELAYS = { patientProfile: 120, appointments: 80, clinicHours: 40 };
const SUM = DELAYS.patientProfile + DELAYS.appointments + DELAYS.clinicHours; // 240
const LONGEST = DELAYS.patientProfile; // 120

const createTasks = () => createIndependentRequestSpecs(DELAYS).map(toSimulatedTask);

describe("Sequential processing", () => {
  it("takes about the SUM of the task delays", async () => {
    const report = await runSequentially(createTasks());
    assert.ok(report.totalDurationMs >= SUM - EARLY_FIRE_TOLERANCE_MS, `total ${report.totalDurationMs}`);
    assert.ok(report.totalDurationMs < SUM + 3 * TIMER_TOLERANCE_MS, `total ${report.totalDurationMs}`);
  });

  it("starts each task only after the previous one ended", async () => {
    const { outcomes, peakConcurrency } = await runSequentially(createTasks());
    assert.equal(peakConcurrency, 1);
    for (let i = 1; i < outcomes.length; i++) {
      const previous = outcomes[i - 1];
      const current = outcomes[i];
      assert.ok(previous && current && current.startedAtMs >= previous.endedAtMs);
    }
  });

  it("records a failed task without losing the others", async () => {
    const tasks = createIndependentRequestSpecs(DELAYS).map((spec, index) =>
      toSimulatedTask(index === 0 ? { ...spec, failWith: "profile service down" } : spec),
    );
    const report = await runSequentially(tasks);
    assert.equal(report.rejectedCount, 1);
    assert.equal(report.fulfilledCount, 2);
    assert.deepEqual(
      report.outcomes.map((o) => o.status),
      ["rejected", "fulfilled", "fulfilled"],
    );
  });
});

describe("Parallel processing", () => {
  it("takes about the LONGEST task delay, not the sum", async () => {
    const report = await runInParallel(createTasks());
    assert.ok(report.totalDurationMs >= LONGEST - EARLY_FIRE_TOLERANCE_MS, `total ${report.totalDurationMs}`);
    assert.ok(report.totalDurationMs < LONGEST + TIMER_TOLERANCE_MS, `total ${report.totalDurationMs}`);
  });

  it("runs every task at the same time and keeps input order", async () => {
    const report = await runInParallel(createTasks());
    assert.equal(report.peakConcurrency, 3);
    assert.deepEqual(
      report.outcomes.map((o) => o.name),
      ["patientProfile", "appointments", "clinicHours"],
    );
    report.outcomes.forEach((o) => assert.ok(o.startedAtMs < 5, `${o.name} started at ${o.startedAtMs}`));
  });

  it("keeps successful results when one task fails", async () => {
    const tasks = createIndependentRequestSpecs(DELAYS).map((spec) =>
      toSimulatedTask(spec.name === "appointments" ? { ...spec, failWith: "scheduling API returned 500" } : spec),
    );
    const report = await runInParallel(tasks);
    const failed = report.outcomes.find((o) => o.name === "appointments");
    assert.equal(failed?.status, "rejected");
    assert.equal(failed?.status === "rejected" ? failed.error : undefined, "scheduling API returned 500");
    assert.equal(report.fulfilledCount, 2);
  });
});

describe("Sequential vs parallel", () => {
  it("parallel is clearly faster for independent I/O, with identical results", async () => {
    const sequential = await runSequentially(createTasks());
    const parallel = await runInParallel(createTasks());

    assert.ok(
      parallel.totalDurationMs < sequential.totalDurationMs * 0.75,
      `parallel ${parallel.totalDurationMs} ms vs sequential ${sequential.totalDurationMs} ms`,
    );
    const values = (report: typeof sequential) =>
      report.outcomes.map((o) => (o.status === "fulfilled" ? o.value : o.error));
    assert.deepEqual(values(parallel), values(sequential));
  });
});
