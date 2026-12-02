import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { simulateRequest } from "../../src/services/simulated-request.service.js";
import { isAbortError } from "../../src/utils/async.js";
import { startStopwatch } from "../../src/utils/timing.js";
import { TIMER_TOLERANCE_MS } from "../helpers/timing.js";

const succeed = (name: string, delayMs: number) => simulateRequest({ name, delayMs, result: name });
const fail = (name: string, delayMs: number) =>
  simulateRequest({ name, delayMs, result: name, failWith: `${name} failed` });

describe("Promise success and failure", () => {
  it("a simulated request fulfills with its result", async () => {
    assert.deepEqual(await simulateRequest({ name: "profile", delayMs: 10, result: { id: "demo-1" } }), {
      id: "demo-1",
    });
  });

  it("a simulated request rejects with its failure message", async () => {
    await assert.rejects(fail("billing", 10), { message: "billing failed" });
  });

  it("a simulated request can be cancelled", async () => {
    await assert.rejects(
      simulateRequest({ name: "slow", delayMs: 1_000, result: null }, AbortSignal.timeout(20)),
      (error: unknown) => isAbortError(error),
    );
  });
});

describe("Promise combinators", () => {
  it("Promise.all resolves with every value, in input order", async () => {
    assert.deepEqual(await Promise.all([succeed("slow", 40), succeed("fast", 10)]), ["slow", "fast"]);
  });

  it("Promise.all rejects on the first failure without waiting for slower promises", async () => {
    const sw = startStopwatch();
    await assert.rejects(Promise.all([succeed("slow", 300), fail("quick", 20)]), { message: "quick failed" });
    assert.ok(sw.elapsed() < 20 + TIMER_TOLERANCE_MS);
  });

  it("Promise.allSettled keeps every outcome and never rejects", async () => {
    const results = await Promise.allSettled([succeed("a", 10), fail("b", 10)]);
    assert.equal(results[0]?.status, "fulfilled");
    assert.equal(results[1]?.status, "rejected");
  });

  it("Promise.race settles with the first promise to settle, even a rejection", async () => {
    assert.equal(await Promise.race([succeed("slow", 80), succeed("fast", 10)]), "fast");
    await assert.rejects(Promise.race([succeed("slow", 80), fail("fast", 10)]), { message: "fast failed" });
  });

  it("Promise.any returns the first success and ignores failures", async () => {
    assert.equal(await Promise.any([fail("primary", 10), succeed("backup", 30)]), "backup");
  });

  it("Promise.any rejects with AggregateError when everything fails", async () => {
    await assert.rejects(Promise.any([fail("a", 10), fail("b", 10)]), (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors.length, 2);
      return true;
    });
  });
});
