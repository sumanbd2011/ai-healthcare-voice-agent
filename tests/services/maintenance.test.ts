import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { captureOutput } from "../helpers/capture-output.js";
import { withFakeTime } from "../helpers/fake-time.js";

process.env["LOG_LEVEL"] = "warn"; // the failure test reads WARN lines
const { MaintenanceService } = await import("../../src/services/maintenance.service.js");
const { DatabaseQueryError } = await import("../../src/infrastructure/database/database-errors.js");
const { InMemoryRealtimeTicketStore } = await import("../../src/modules/realtime/realtime-ticket.store.js");
const { InMemoryIdempotencyStore } = await import("../../src/services/idempotency.service.js");
type ExpiringStore = import("../../src/interfaces/maintenance.interface.js").ExpiringStore;

/** A fake store: returns the queued counts (then 0), records when it was called and with which limit. */
function scriptedStore(counts: number[], { workMs = 0 } = {}) {
  const calls: { at: number; limit: number }[] = [];
  const store: ExpiringStore = {
    async deleteExpired(limit) {
      calls.push({ at: Date.now(), limit });
      if (workMs > 0) await new Promise((resolve) => setTimeout(resolve, workMs));
      return counts.shift() ?? 0;
    },
  };
  return { store, calls };
}

describe("MaintenanceService (fake time)", () => {
  it("first runs one interval after start(), deletes in batches until a short batch, then repeats every interval", async () => {
    await withFakeTime(async (clock) => {
      const tickets = scriptedStore([3, 3, 1, 2]);
      const service = new MaintenanceService([{ name: "tickets", store: tickets.store }], { intervalMs: 1_000, batchSize: 3 });
      service.start();
      await clock.advance(999);
      assert.equal(tickets.calls.length, 0, "nothing before the first interval");
      await clock.advance(1);
      assert.deepEqual(tickets.calls, [
        { at: 1_000, limit: 3 },
        { at: 1_000, limit: 3 },
        { at: 1_000, limit: 3 }, // returned 1 < 3: done for this run
      ]);
      await clock.advance(1_000);
      assert.deepEqual(tickets.calls.slice(3), [{ at: 2_000, limit: 3 }]);
      await service.stop();
    });
  });

  it("caps the batches per store per run; the rest waits for the next run", async () => {
    await withFakeTime(async () => {
      const busy = scriptedStore(Array.from({ length: 100 }, () => 10));
      const service = new MaintenanceService([{ name: "busy", store: busy.store }], { batchSize: 10, maxBatchesPerRun: 4 });
      assert.deepEqual(await service.runOnce(), { busy: 40 });
      assert.equal(busy.calls.length, 4);
    });
  });

  it("never overlaps runs: the next run starts one interval after the previous one FINISHED", async () => {
    await withFakeTime(async (clock) => {
      const slow = scriptedStore([], { workMs: 1_500 });
      const service = new MaintenanceService([{ name: "slow", store: slow.store }], { intervalMs: 1_000, batchSize: 5 });
      service.start();
      await clock.advance(6_000);
      // starts: 1000 (ends 2500) → 3500 (ends 5000) → 6000
      assert.deepEqual(slow.calls.map((call) => call.at), [1_000, 3_500, 6_000]);
      await clock.run(service.stop());
    });
  });

  it("stop() cancels future runs and waits for the batch in progress", async () => {
    await withFakeTime(async (clock) => {
      const slow = scriptedStore([5, 5, 5], { workMs: 50 });
      const service = new MaintenanceService([{ name: "slow", store: slow.store }], { intervalMs: 1_000, batchSize: 5 });
      service.start();
      await clock.advance(1_010); // the first batch is in progress
      let stopped = false;
      const stopping = service.stop().then(() => (stopped = true));
      await clock.advance(39);
      assert.equal(stopped, false, "waits for the running batch");
      await clock.advance(1);
      await stopping;
      assert.equal(stopped, true);
      assert.equal(slow.calls.length, 1, "no further batch after stop()");
      await clock.advance(5_000);
      assert.equal(slow.calls.length, 1, "no further run after stop()");
    });
  });

  it("a failing store is logged with a reason code only; other stores still run and the schedule continues", async () => {
    await withFakeTime(async (clock) => {
      let failures = 0;
      const broken: ExpiringStore = {
        async deleteExpired() {
          failures += 1;
          if (failures === 1) throw new DatabaseQueryError({ code: "ETIMEOUT", message: "Timeout: DELETE ... 'Ana Patient'" });
          throw new Error("raw driver text with 'Ana Patient'");
        },
      };
      const healthy = scriptedStore([2, 0]);
      const service = new MaintenanceService(
        [
          { name: "broken", store: broken },
          { name: "healthy", store: healthy.store },
        ],
        { intervalMs: 1_000, batchSize: 5 },
      );
      const output = await captureOutput(async () => {
        service.start();
        await clock.advance(2_000);
        await service.stop();
      });
      assert.equal(failures, 2, "retried on the next run");
      assert.deepEqual(healthy.calls.map((call) => call.at), [1_000, 2_000]);
      assert.match(output, /Expired-row cleanup failed/);
      assert.match(output, /"task":"broken"/);
      assert.match(output, /"reason":"TIMEOUT"/);
      assert.match(output, /"reason":"UNEXPECTED_ERROR"/);
      assert.doesNotMatch(output, /Ana Patient/, "no driver text in the logs");
    });
  });

  it("end to end with the in-memory stores: expired tickets and keys are gone after one run", async () => {
    await withFakeTime(async (clock) => {
      const tickets = new InMemoryRealtimeTicketStore({ now: () => Date.now() });
      const keys = new InMemoryIdempotencyStore({ ttlMs: 500, now: () => Date.now() });
      const user = { id: "alice", roles: ["patient" as const], method: "mock" as const };
      await tickets.issue(user, 500);
      await tickets.issue(user, 500);
      const keeper = await tickets.issue(user, 60_000);
      await keys.begin("internal:a");
      const service = new MaintenanceService(
        [
          { name: "realtime-tickets", store: tickets },
          { name: "idempotency-keys", store: keys },
        ],
        { intervalMs: 1_000 },
      );
      service.start();
      await clock.advance(1_000);
      assert.equal(tickets.size, 1);
      assert.equal(keys.size, 0);
      assert.deepEqual(await tickets.consume(keeper.ticket), user);
      await service.stop();
    });
  });
});
