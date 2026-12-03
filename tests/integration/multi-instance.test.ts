import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { request } from "../helpers/http.js";
import { integrationEnv, integrationSkip } from "../helpers/integration.js";
import { startRealtimeTestServer, type RealtimeTestServer } from "../helpers/realtime-server.js";
import type { UpgradeRejection } from "../helpers/ws-client.js";

process.env["LOG_LEVEL"] = "error";
const { signWebhookPayload } = await import("../../src/modules/webhooks/hmac-signature.verifier.js");
const { createMigrator } = await import("../../src/infrastructure/database/migrator.js");
const { SqlServerRealtimeTicketStore } = await import("../../src/modules/realtime/realtime-ticket.sqlserver.store.js");
const { SqlServerIdempotencyStore } = await import("../../src/services/idempotency.sqlserver.store.js");

const SECRET = "integration-webhook-secret-0123456789";

/** The developer's .env forced to NODE_ENV=test + sqlserver (TEST_DB_NAME), as plain strings. */
function sqlServerEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(integrationEnv({ WEBHOOK_SIGNING_SECRET: SECRET, RATE_LIMIT_MAX_REQUESTS: "100000" }))) {
    if (value !== undefined) env[name] = value;
  }
  return env;
}

const rejection = (attempt: Promise<unknown>) =>
  attempt.then(
    () => assert.fail("the upgrade should have been rejected"),
    (error: UpgradeRejection) => error,
  );

/**
 * Two app instances ("server A" and "server B"), each with its own connection pool, sharing one
 * SQL Server database: exactly the situation behind a load balancer. Tickets and webhook claims
 * must hold across them, which the in-memory stores cannot do.
 */
describe("Two instances sharing SQL Server (tickets + webhook idempotency)", { skip: integrationSkip }, () => {
  let a: RealtimeTestServer;
  let b: RealtimeTestServer;

  before(async () => {
    a = await startRealtimeTestServer({ env: sqlServerEnv() });
    b = await startRealtimeTestServer({ env: sqlServerEnv() });
    for (const server of [a, b]) {
      assert.equal(server.config.database.provider, "sqlserver");
      assert.ok(server.deps.realtimeTicketStore instanceof SqlServerRealtimeTicketStore);
      assert.ok(server.deps.idempotencyStore instanceof SqlServerIdempotencyStore);
    }
    assert.ok(a.deps.database !== null);
    assert.equal((await createMigrator(a.deps.database).migrateToLatest()).error, undefined);
  });
  beforeEach(async () => {
    await a.deps.database?.deleteFrom("RealtimeTickets").execute();
    await a.deps.database?.deleteFrom("IdempotencyKeys").execute();
  });
  after(async () => {
    await a?.close();
    await b?.close();
    await a?.deps.database?.deleteFrom("RealtimeTickets").execute();
    await a?.deps.database?.deleteFrom("IdempotencyKeys").execute();
    await a?.deps.database?.destroy();
    await b?.deps.database?.destroy();
  });

  it("a ticket issued by server A opens a WebSocket on server B, exactly once", async () => {
    const ticket = await a.issueTicket("alice", "doctor");
    const url = (server: RealtimeTestServer) => `${server.wsUrl}?ticket=${encodeURIComponent(ticket)}`;
    const client = await b.connect({}, url(b));
    const welcome = await client.next("welcome");
    assert.deepEqual(welcome.payload.user, { id: "alice", roles: ["doctor"] });
    assert.equal((await rejection(a.connect({}, url(a)))).statusCode, 401, "already used, on either server");
    assert.equal((await rejection(b.connect({}, url(b)))).statusCode, 401);
  });

  it("10 parallel upgrades with one ticket, spread over both servers → exactly 1 opens", async () => {
    const ticket = await a.issueTicket("bob");
    const attempts = await Promise.allSettled(
      Array.from({ length: 10 }, (_, index) => {
        const server = index % 2 === 0 ? a : b;
        return server.connect({}, `${server.wsUrl}?ticket=${encodeURIComponent(ticket)}`);
      }),
    );
    assert.equal(attempts.filter((attempt) => attempt.status === "fulfilled").length, 1);
    for (const attempt of attempts) {
      if (attempt.status === "rejected") assert.equal((attempt.reason as UpgradeRejection).statusCode, 401);
    }
  });

  it("a webhook processed by server A is a duplicate on server B; parallel deliveries are processed once", async () => {
    const deliver = (server: RealtimeTestServer, event: object) => {
      const raw = JSON.stringify(event);
      const timestamp = Math.floor(Date.now() / 1000);
      return request(`${server.api}/webhooks/internal`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Webhook-Timestamp": String(timestamp),
          "X-Webhook-Signature": signWebhookPayload(SECRET, timestamp, Buffer.from(raw)),
        },
        body: raw,
      });
    };
    const event = { id: "evt_multi_1", type: "call.started", occurredAt: new Date().toISOString(), data: { callId: "c1" } };
    assert.equal((await deliver(a, event)).body.data.status, "processed");
    const duplicate = await deliver(b, event);
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.data.status, "duplicate");

    const burst = { ...event, id: "evt_multi_2" };
    const responses = await Promise.all(Array.from({ length: 10 }, (_, index) => deliver(index % 2 === 0 ? a : b, burst)));
    const outcomes = responses.map((res) => (res.status === 200 ? res.body.data.status : `${res.status} ${res.body.error.code}`));
    assert.equal(outcomes.filter((outcome) => outcome === "processed").length, 1, outcomes.join(", "));
    assert.ok(
      outcomes.every((outcome) => ["processed", "duplicate", "409 WEBHOOK_EVENT_IN_PROGRESS"].includes(outcome)),
      outcomes.join(", "),
    );
    const stored = await a.deps.database?.selectFrom("IdempotencyKeys").select(["IdempotencyKey", "State", "Outcome"]).execute();
    assert.deepEqual(stored?.sort((x, y) => x.IdempotencyKey.localeCompare(y.IdempotencyKey)), [
      { IdempotencyKey: "internal:evt_multi_1", State: "completed", Outcome: "processed" },
      { IdempotencyKey: "internal:evt_multi_2", State: "completed", Outcome: "processed" },
    ]);
  });
});
