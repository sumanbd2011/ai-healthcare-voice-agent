import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { simulateRequest } from "../../src/services/simulated-request.service.js";
import { isAbortError } from "../../src/utils/async.js";
import { withFakeTime } from "../helpers/fake-time.js";

const succeed = (name: string, delayMs: number) => simulateRequest({ name, delayMs, result: name });
const fail = (name: string, delayMs: number) =>
  simulateRequest({ name, delayMs, result: name, failWith: `${name} failed` });

// Fake time throughout: settle times are exact virtual milliseconds.

describe("Promise success and failure", () => {
  it("a simulated request fulfills with its result after its delay", async () => {
    await withFakeTime(async (clock) => {
      assert.deepEqual(await clock.run(simulateRequest({ name: "profile", delayMs: 10, result: { id: "demo-1" } })), {
        id: "demo-1",
      });
      assert.equal(clock.now, 10);
    });
  });

  it("a simulated request rejects with its failure message", async () => {
    await withFakeTime(async (clock) => {
      await assert.rejects(clock.run(fail("billing", 10)), { message: "billing failed" });
    });
  });

  it("a simulated request can be cancelled", async () => {
    await withFakeTime(async (clock) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 20);
      await assert.rejects(
        clock.run(simulateRequest({ name: "slow", delayMs: 1_000, result: null }, controller.signal)),
        (error: unknown) => isAbortError(error),
      );
      assert.equal(clock.now, 20);
    });
  });

  it("(real timing smoke) AbortSignal.timeout cancels a simulated request", async () => {
    // Real timers on purpose: AbortSignal.timeout uses Node's internal timers, which mock
    // timers don't control. Only "it was cancelled" is asserted, never how long it took.
    await assert.rejects(
      simulateRequest({ name: "slow", delayMs: 10_000, result: null }, AbortSignal.timeout(20)),
      (error: unknown) => isAbortError(error),
    );
  });
});

describe("Promise combinators", () => {
  it("Promise.all resolves with every value, in input order, when the slowest finishes", async () => {
    await withFakeTime(async (clock) => {
      assert.deepEqual(await clock.run(Promise.all([succeed("slow", 40), succeed("fast", 10)])), ["slow", "fast"]);
      assert.equal(clock.now, 40);
    });
  });

  it("Promise.all rejects on the first failure without waiting for slower promises", async () => {
    await withFakeTime(async (clock) => {
      await assert.rejects(clock.run(Promise.all([succeed("slow", 300), fail("quick", 20)])), {
        message: "quick failed",
      });
      assert.equal(clock.now, 20);
    });
  });

  it("Promise.allSettled keeps every outcome and never rejects", async () => {
    await withFakeTime(async (clock) => {
      const results = await clock.run(Promise.allSettled([succeed("a", 10), fail("b", 10)]));
      assert.equal(results[0]?.status, "fulfilled");
      assert.equal(results[1]?.status, "rejected");
    });
  });

  it("Promise.race settles with the first promise to settle, even a rejection", async () => {
    await withFakeTime(async (clock) => {
      assert.equal(await clock.run(Promise.race([succeed("slow", 80), succeed("fast", 10)])), "fast");
      await assert.rejects(clock.run(Promise.race([succeed("slow", 80), fail("fast", 10)])), {
        message: "fast failed",
      });
    });
  });

  it("Promise.any returns the first success and ignores failures", async () => {
    await withFakeTime(async (clock) => {
      assert.equal(await clock.run(Promise.any([fail("primary", 10), succeed("backup", 30)])), "backup");
      assert.equal(clock.now, 30);
    });
  });

  it("Promise.any rejects with AggregateError when everything fails", async () => {
    await withFakeTime(async (clock) => {
      await assert.rejects(clock.run(Promise.any([fail("a", 10), fail("b", 10)])), (error: unknown) => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.errors.length, 2);
        return true;
      });
    });
  });
});
