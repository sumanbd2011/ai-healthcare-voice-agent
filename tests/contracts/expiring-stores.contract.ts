/**
 * CONTRACTS for the two expiring stores (one-time WebSocket tickets and webhook idempotency keys),
 * run against every implementation: in-memory in `npm test`, SQL Server in `npm run test:integration`.
 * Each test drives an injected clock, so expiry is exact and nothing sleeps.
 */
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";

import type { AuthenticatedUser } from "../../src/interfaces/auth.interface.js";
import type { IdempotencyStore } from "../../src/interfaces/idempotency.interface.js";
import type { RealtimeTicketStore } from "../../src/modules/realtime/realtime-ticket.store.js";

/** 2026-12-03 09:00:00.000 UTC: a realistic instant (DATETIME2 stores it exactly, to the millisecond). */
const T0 = Date.UTC(2026, 11, 3, 9);

/** A clock the test moves by hand. */
function manualClock() {
  const clock = { now: T0, read: () => clock.now };
  return clock;
}

export interface ExpiringStoreContractOptions<Store, Extra> {
  /** Returns an EMPTY store that reads time from `now`. Called at the start of every test. */
  create: (options: { now: () => number } & Extra) => Promise<Store>;
  close?: () => Promise<void>;
  skip?: false | string;
}

const ALICE: AuthenticatedUser = { id: "alice", roles: ["doctor", "admin"], method: "mock" };
const BOB: AuthenticatedUser = { id: "bob", roles: ["patient"], method: "mock" };

export function describeRealtimeTicketStoreContract(
  name: string,
  { create, close, skip = false }: ExpiringStoreContractOptions<RealtimeTicketStore, { maxTickets?: number }>,
): void {
  describe(`RealtimeTicketStore contract: ${name}`, { skip }, () => {
    if (close !== undefined) after(close);

    it("issues an rt_ ticket that expires ttl ms after now and works exactly once", async () => {
      const clock = manualClock();
      const store = await create({ now: clock.read });
      const issued = await store.issue(ALICE, 30_000);
      assert.match(issued.ticket, /^rt_[A-Za-z0-9_-]{43}$/);
      assert.equal(issued.expiresAt.getTime(), T0 + 30_000);
      assert.deepEqual(await store.consume(issued.ticket), ALICE);
      assert.equal(await store.consume(issued.ticket), null, "single use");
    });

    it("binds each ticket to the user it was issued to (id, roles in order, method)", async () => {
      const store = await create({ now: manualClock().read });
      const service: AuthenticatedUser = { id: "Svc_Bot-1", roles: [], method: "jwt" };
      const forAlice = await store.issue(ALICE, 30_000);
      const forBob = await store.issue(BOB, 30_000);
      const forService = await store.issue(service, 30_000);
      assert.deepEqual(await store.consume(forBob.ticket), BOB);
      assert.deepEqual(await store.consume(forService.ticket), service);
      assert.deepEqual(await store.consume(forAlice.ticket), ALICE);
    });

    it("unknown, malformed and empty tickets are null and don't affect real ones", async () => {
      const store = await create({ now: manualClock().read });
      const real = await store.issue(ALICE, 30_000);
      for (const bogus of ["", "rt_short", `rt_${"A".repeat(43)}`, `${real.ticket}x`, real.ticket.toUpperCase()]) {
        assert.equal(await store.consume(bogus), null, bogus);
      }
      assert.deepEqual(await store.consume(real.ticket), ALICE);
    });

    it("expires at exactly the TTL: valid 1 ms before, rejected at the expiry instant", async () => {
      const clock = manualClock();
      const store = await create({ now: clock.read });
      const early = await store.issue(ALICE, 1_000);
      const late = await store.issue(ALICE, 1_000);
      clock.now = T0 + 999;
      assert.deepEqual(await store.consume(early.ticket), ALICE);
      clock.now = T0 + 1_000;
      assert.equal(await store.consume(late.ticket), null);
    });

    it("20 parallel consumes of one ticket → exactly 1 succeeds", async () => {
      const store = await create({ now: manualClock().read });
      const { ticket } = await store.issue(ALICE, 30_000);
      const results = await Promise.all(Array.from({ length: 20 }, () => store.consume(ticket)));
      assert.equal(results.filter((user) => user !== null).length, 1);
      assert.deepEqual(results.find((user) => user !== null), ALICE);
    });

    it("caps outstanding tickets with 429; expired tickets no longer count", async () => {
      const clock = manualClock();
      const store = await create({ now: clock.read, maxTickets: 2 });
      await store.issue(ALICE, 1_000);
      await store.issue(BOB, 1_000);
      await assert.rejects(store.issue(ALICE, 1_000), { code: "TOO_MANY_REQUESTS" });
      clock.now = T0 + 1_000;
      const fresh = await store.issue(ALICE, 1_000);
      assert.deepEqual(await store.consume(fresh.ticket), ALICE);
    });

    it("deleteExpired removes only expired tickets, at most `limit` per call", async () => {
      const clock = manualClock();
      const store = await create({ now: clock.read });
      for (let i = 0; i < 3; i += 1) await store.issue(ALICE, 1_000);
      const keep = [await store.issue(BOB, 10_000), await store.issue(BOB, 10_000)];
      clock.now = T0 + 1_000;
      assert.deepEqual([await store.deleteExpired(2), await store.deleteExpired(2), await store.deleteExpired(2)], [2, 1, 0]);
      for (const { ticket } of keep) assert.deepEqual(await store.consume(ticket), BOB, "unexpired tickets survive the cleanup");
    });
  });
}

export function describeIdempotencyStoreContract(
  name: string,
  { create, close, skip = false }: ExpiringStoreContractOptions<IdempotencyStore, { ttlMs?: number }>,
): void {
  describe(`IdempotencyStore contract: ${name}`, { skip }, () => {
    if (close !== undefined) after(close);

    it("20 parallel begin() calls for one key → exactly 1 acquires; the rest see it in progress", async () => {
      const store = await create({ now: manualClock().read });
      const claims = await Promise.all(Array.from({ length: 20 }, () => store.begin("internal:evt_1")));
      assert.equal(claims.filter((claim) => claim.acquired).length, 1);
      for (const claim of claims) if (!claim.acquired) assert.equal(claim.record.state, "in-progress");
    });

    it("reports in-progress, then completed with the outcome and both timestamps", async () => {
      const clock = manualClock();
      const store = await create({ now: clock.read });
      assert.deepEqual(await store.begin("internal:evt_2"), { acquired: true });
      clock.now = T0 + 5;
      assert.deepEqual(await store.begin("internal:evt_2"), {
        acquired: false,
        record: { key: "internal:evt_2", state: "in-progress", firstSeenAt: T0 },
      });
      clock.now = T0 + 10;
      await store.complete("internal:evt_2", "processed");
      assert.deepEqual(await store.begin("internal:evt_2"), {
        acquired: false,
        record: { key: "internal:evt_2", state: "completed", firstSeenAt: T0, completedAt: T0 + 10, outcome: "processed" },
      });
    });

    it("release() lets the key be claimed again; releasing or completing an unknown key is a no-op", async () => {
      const store = await create({ now: manualClock().read });
      await store.begin("internal:evt_3");
      await store.release("internal:evt_3");
      assert.equal((await store.begin("internal:evt_3")).acquired, true);
      await store.release("internal:never-seen");
      await store.complete("internal:never-seen-either", "processed");
      assert.equal((await store.begin("internal:never-seen-either")).acquired, true, "complete() did not create a record");
    });

    it("keys are case-sensitive", async () => {
      const store = await create({ now: manualClock().read });
      assert.equal((await store.begin("internal:EVT_4")).acquired, true);
      assert.equal((await store.begin("internal:evt_4")).acquired, true);
    });

    it("remembers a key for exactly ttlMs: still a duplicate at ttl, claimable 1 ms later", async () => {
      const clock = manualClock();
      const store = await create({ now: clock.read, ttlMs: 100 });
      await store.begin("internal:evt_5");
      await store.complete("internal:evt_5", "processed");
      clock.now = T0 + 100;
      assert.equal((await store.begin("internal:evt_5")).acquired, false);
      clock.now = T0 + 101;
      assert.equal((await store.begin("internal:evt_5")).acquired, true);
      const again = await store.begin("internal:evt_5");
      assert.ok(!again.acquired);
      assert.deepEqual(again.record, { key: "internal:evt_5", state: "in-progress", firstSeenAt: T0 + 101 }, "a fresh claim, not the old record");
    });

    it("10 parallel begin() calls on an EXPIRED key → exactly 1 re-acquires it", async () => {
      const clock = manualClock();
      const store = await create({ now: clock.read, ttlMs: 100 });
      await store.begin("internal:evt_6");
      clock.now = T0 + 500;
      const claims = await Promise.all(Array.from({ length: 10 }, () => store.begin("internal:evt_6")));
      assert.equal(claims.filter((claim) => claim.acquired).length, 1);
    });

    it("deleteExpired removes only expired keys, at most `limit` per call", async () => {
      const clock = manualClock();
      const store = await create({ now: clock.read, ttlMs: 100 });
      for (const id of ["a", "b", "c"]) await store.begin(`internal:${id}`);
      clock.now = T0 + 50;
      await store.begin("internal:d");
      clock.now = T0 + 101;
      assert.deepEqual([await store.deleteExpired(2), await store.deleteExpired(2), await store.deleteExpired(2)], [2, 1, 0]);
      assert.equal((await store.begin("internal:d")).acquired, false, "the unexpired key is still remembered");
      assert.equal((await store.begin("internal:a")).acquired, true);
    });
  });
}
