import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { request, startTestServer, type TestServer } from "../helpers/http.js";

process.env["LOG_LEVEL"] = "error";
const { createApp } = await import("../../src/app.js");
const { loadConfig } = await import("../../src/config/index.js");
const { createDependencies } = await import("../../src/dependencies.js");
const { signWebhookPayload, HmacSha256SignatureVerifier } = await import(
  "../../src/modules/webhooks/hmac-signature.verifier.js"
);
type WebhookEventHandler = import("../../src/modules/webhooks/webhook.types.js").WebhookEventHandler;

const SECRET = "test-webhook-secret-0123456789abcdef";
const config = loadConfig({
  NODE_ENV: "development",
  LOG_LEVEL: "error",
  WEBHOOK_SIGNING_SECRET: SECRET,
  RATE_LIMIT_MAX_REQUESTS: "100000",
});

let eventCounter = 0;
function makeEvent(overrides: Record<string, unknown> = {}) {
  eventCounter += 1;
  return { id: `evt_test_${eventCounter}`, type: "call.started", occurredAt: new Date().toISOString(), data: { callId: "c1" }, ...overrides };
}

function signedHeaders(rawBody: string, { secret = SECRET, timestamp = Math.floor(Date.now() / 1000) } = {}) {
  return {
    "Content-Type": "application/json",
    "X-Webhook-Timestamp": String(timestamp),
    "X-Webhook-Signature": signWebhookPayload(secret, timestamp, Buffer.from(rawBody)),
  };
}

async function startApp(handlers?: Map<string, WebhookEventHandler>) {
  const deps = createDependencies(config, handlers === undefined ? {} : { webhookHandlers: handlers });
  return startTestServer(createApp(config, deps));
}

describe("Webhooks API", () => {
  let server: TestServer;
  let url: string;

  before(async () => {
    server = await startApp();
    url = `${server.origin}/api/v1/webhooks/internal`;
  });
  after(() => server.close());

  const send = (rawBody: string, headers = signedHeaders(rawBody)) => request(url, { method: "POST", headers, body: rawBody });

  it("processes a correctly signed event", async () => {
    const event = makeEvent();
    const res = await send(JSON.stringify(event));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data, { provider: "internal", eventId: event.id, eventType: "call.started", status: "processed" });
  });

  it("detects duplicate deliveries of the same event ID", async () => {
    const raw = JSON.stringify(makeEvent());
    assert.equal((await send(raw)).body.data.status, "processed");
    const again = await send(raw);
    assert.equal(again.status, 200, "duplicates are acknowledged so the sender stops retrying");
    assert.equal(again.body.data.status, "duplicate");
    assert.equal(again.body.message, "Duplicate webhook ignored");
  });

  it("acknowledges but ignores event types without a handler", async () => {
    const res = await send(JSON.stringify(makeEvent({ type: "invoice.paid" })));
    assert.equal(res.status, 200);
    assert.equal(res.body.data.status, "ignored");
  });

  describe("signature verification", () => {
    it("401 for a wrong signature, without revealing the reason", async () => {
      const raw = JSON.stringify(makeEvent());
      const res = await send(raw, signedHeaders(raw, { secret: "another-secret-that-is-long-enough-xx" }));
      assert.equal(res.status, 401);
      assert.equal(res.body.error.code, "INVALID_SIGNATURE");
      assert.equal(res.body.error.details, undefined);
    });

    it("401 when the body was modified after signing", async () => {
      const raw = JSON.stringify(makeEvent());
      const tampered = raw.replace("c1", "c2");
      assert.equal((await send(tampered, signedHeaders(raw))).status, 401);
    });

    it("401 for missing headers or a stale timestamp (replay protection)", async () => {
      const raw = JSON.stringify(makeEvent());
      assert.equal((await send(raw, { "Content-Type": "application/json" } as ReturnType<typeof signedHeaders>)).status, 401);
      const stale = Math.floor(Date.now() / 1000) - 301;
      assert.equal((await send(raw, signedHeaders(raw, { timestamp: stale }))).status, 401);
    });

    it("the signature is checked before the payload is parsed", async () => {
      const res = await send("{not json", { "Content-Type": "application/json" } as ReturnType<typeof signedHeaders>);
      assert.equal(res.status, 401);
    });
  });

  describe("payload handling", () => {
    it("400 for signed but malformed JSON", async () => {
      const res = await send("{not json");
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, "INVALID_JSON");
    });

    it("415 for a non-JSON content type", async () => {
      const raw = JSON.stringify(makeEvent());
      const res = await send(raw, { ...signedHeaders(raw), "Content-Type": "text/plain" });
      assert.equal(res.status, 415);
    });

    it("422 for an invalid event envelope", async () => {
      const res = await send(JSON.stringify({ id: "bad id!", type: "Started", occurredAt: "yesterday", extra: 1 }));
      assert.equal(res.status, 422);
      const fields = res.body.error.details.issues.map((i: { field: string }) => i.field).sort();
      assert.deepEqual(fields, ["extra", "id", "occurredAt", "type"]);
    });

    it("413 when the body exceeds the webhook size limit", async () => {
      const raw = JSON.stringify(makeEvent({ data: { blob: "x".repeat(300 * 1024) } }));
      const res = await send(raw);
      assert.equal(res.status, 413);
      assert.equal(res.body.error.code, "PAYLOAD_TOO_LARGE");
    });
  });

  it("404 for an unknown provider, 422 for an invalid provider name, 405 for GET", async () => {
    const raw = JSON.stringify(makeEvent());
    const unknown = await request(`${server.origin}/api/v1/webhooks/twilio`, { method: "POST", headers: signedHeaders(raw), body: raw });
    assert.equal(unknown.status, 404);
    const invalid = await request(`${server.origin}/api/v1/webhooks/BAD_NAME`, { method: "POST", headers: signedHeaders(raw), body: raw });
    assert.equal(invalid.status, 422);
    const get = await request(url);
    assert.equal(get.status, 405);
    assert.equal(get.headers.get("allow"), "POST");
  });
});

describe("Webhooks: failure and concurrency", () => {
  it("a failing handler releases the event so the sender's retry is processed", async () => {
    let attempts = 0;
    const server = await startApp(
      new Map<string, WebhookEventHandler>([
        [
          "call.started",
          async () => {
            attempts += 1;
            if (attempts === 1) throw new Error("downstream unavailable");
          },
        ],
      ]),
    );
    try {
      const url = `${server.origin}/api/v1/webhooks/internal`;
      const raw = JSON.stringify(makeEvent());
      const first = await request(url, { method: "POST", headers: signedHeaders(raw), body: raw });
      assert.equal(first.status, 500);
      assert.equal(first.body.error.code, "INTERNAL_SERVER_ERROR");
      assert.doesNotMatch(first.body.message, /downstream unavailable/, "client message stays generic");

      const retry = await request(url, { method: "POST", headers: signedHeaders(raw), body: raw });
      assert.equal(retry.status, 200);
      assert.equal(retry.body.data.status, "processed");
      assert.equal(attempts, 2);
    } finally {
      await server.close();
    }
  });

  it("409 for a concurrent delivery of an event that is still being processed", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const handlerStarted = new Promise<void>((resolve) => (started = resolve));
    const server = await startApp(
      new Map<string, WebhookEventHandler>([
        [
          "call.started",
          async () => {
            started();
            await gate;
          },
        ],
      ]),
    );
    try {
      const url = `${server.origin}/api/v1/webhooks/internal`;
      const raw = JSON.stringify(makeEvent());
      const first = request(url, { method: "POST", headers: signedHeaders(raw), body: raw });
      await handlerStarted;

      const second = await request(url, { method: "POST", headers: signedHeaders(raw), body: raw });
      assert.equal(second.status, 409);
      assert.equal(second.body.error.code, "WEBHOOK_EVENT_IN_PROGRESS");
      assert.equal(second.headers.get("retry-after"), "5");

      release();
      assert.equal((await first).body.data.status, "processed");
    } finally {
      await server.close();
    }
  });
});

describe("HmacSha256SignatureVerifier (unit)", () => {
  const now = 1_767_225_600;
  const verifier = new HmacSha256SignatureVerifier(SECRET, { nowSeconds: () => now });
  const rawBody = Buffer.from('{"hello":"world"}');
  const requestWith = (headers: Record<string, string>) => ({
    provider: "internal",
    rawBody,
    headers,
    url: "http://localhost/api/v1/webhooks/internal",
    contentType: "application/json",
  });

  it("accepts a valid signature and rejects everything else with a reason", async () => {
    const signature = signWebhookPayload(SECRET, now, rawBody);
    assert.deepEqual(await verifier.verify(requestWith({ "x-webhook-signature": signature, "x-webhook-timestamp": String(now) })), { valid: true });

    const cases: Record<string, string>[] = [
      {},
      { "x-webhook-signature": signature, "x-webhook-timestamp": "abc" },
      { "x-webhook-signature": signature, "x-webhook-timestamp": String(now + 301) },
      { "x-webhook-signature": "v1=deadbeef", "x-webhook-timestamp": String(now) },
      { "x-webhook-signature": signature.replace("v1=", "v0="), "x-webhook-timestamp": String(now) },
    ];
    for (const headers of cases) {
      const result = await verifier.verify(requestWith(headers));
      assert.equal(result.valid, false, JSON.stringify(headers));
      assert.ok(!result.valid && result.reason.length > 0);
    }
  });
});
