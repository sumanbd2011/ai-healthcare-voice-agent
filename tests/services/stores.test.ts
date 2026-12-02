import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { InMemoryRateLimitStore } from "../../src/middleware/rate-limit.middleware.js";
import { InMemoryIdempotencyStore } from "../../src/services/idempotency.service.js";

describe("InMemoryIdempotencyStore", () => {
  it("only the first begin() acquires a key", async () => {
    const store = new InMemoryIdempotencyStore();
    const claims = await Promise.all([store.begin("k"), store.begin("k"), store.begin("k")]);
    assert.equal(claims.filter((c) => c.acquired).length, 1);
  });

  it("reports in-progress, then completed with the outcome", async () => {
    const store = new InMemoryIdempotencyStore();
    await store.begin("k");
    const during = await store.begin("k");
    assert.ok(!during.acquired && during.record.state === "in-progress");

    await store.complete("k", "processed");
    const afterwards = await store.begin("k");
    assert.ok(!afterwards.acquired);
    assert.equal(afterwards.record.state, "completed");
    assert.equal(afterwards.record.outcome, "processed");
  });

  it("release() lets the key be claimed again", async () => {
    const store = new InMemoryIdempotencyStore();
    await store.begin("k");
    await store.release("k");
    assert.equal((await store.begin("k")).acquired, true);
  });

  it("forgets keys after the TTL", async () => {
    let now = 1_000;
    const store = new InMemoryIdempotencyStore({ ttlMs: 100, now: () => now });
    await store.begin("k");
    await store.complete("k", "processed");
    now += 50;
    assert.equal((await store.begin("k")).acquired, false);
    now += 100;
    assert.equal((await store.begin("k")).acquired, true);
  });

  it("evicts the oldest keys beyond maxEntries", async () => {
    const store = new InMemoryIdempotencyStore({ maxEntries: 2 });
    await store.begin("a");
    await store.begin("b");
    await store.begin("c");
    assert.equal(store.size, 2);
    assert.equal((await store.begin("a")).acquired, true, "oldest key was evicted");
    assert.equal((await store.begin("c")).acquired, false);
  });
});

describe("InMemoryRateLimitStore", () => {
  it("counts hits per key within a window", async () => {
    const store = new InMemoryRateLimitStore();
    assert.deepEqual(await store.hit("a", 1000, 0), { count: 1, resetAt: 1000 });
    assert.deepEqual(await store.hit("a", 1000, 10), { count: 2, resetAt: 1000 });
    assert.deepEqual(await store.hit("b", 1000, 10), { count: 1, resetAt: 1010 });
  });

  it("starts a new window after the reset time", async () => {
    const store = new InMemoryRateLimitStore();
    await store.hit("a", 1000, 0);
    await store.hit("a", 1000, 500);
    assert.deepEqual(await store.hit("a", 1000, 1000), { count: 1, resetAt: 2000 });
  });

  it("sweeps expired windows so memory stays bounded", async () => {
    const store = new InMemoryRateLimitStore();
    for (let i = 0; i < 50; i += 1) await store.hit(`client-${i}`, 1000, 0);
    assert.equal(store.size, 50);
    await store.hit("late", 1000, 5000);
    assert.equal(store.size, 1);
  });
});
