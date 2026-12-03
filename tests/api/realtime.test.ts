import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";

import { request } from "../helpers/http.js";
import { PRODUCTION_DB_ENV } from "../helpers/production-env.js";
import { TestWsClient, waitFor, type ConnectOptions, type UpgradeRejection } from "../helpers/ws-client.js";

process.env["LOG_LEVEL"] = "error";
const { createApp } = await import("../../src/app.js");
const { loadConfig } = await import("../../src/config/index.js");
const { createDependencies } = await import("../../src/dependencies.js");
const { createRealtimeServer } = await import("../../src/modules/realtime/realtime.server.js");
const { MessageRouter } = await import("../../src/modules/realtime/message-router.js");
const { pingMessageSchema } = await import("../../src/modules/realtime/realtime.schemas.js");
type RealtimeServerOptions = import("../../src/modules/realtime/realtime.server.js").RealtimeServerOptions;

const DEV_AUTH = { "X-Dev-User-Id": "caller-1", "X-Dev-User-Roles": "patient" };
const SILENT_FRAME = Buffer.alloc(160, 0xff).toString("base64");

async function startServer(env: Record<string, string> = {}, options: RealtimeServerOptions = {}) {
  const config = loadConfig({ NODE_ENV: "development", LOG_LEVEL: "error", RATE_LIMIT_MAX_REQUESTS: "100000", ...env });
  const deps = createDependencies(config);
  const http = createServer(createApp(config, deps));
  const realtime = createRealtimeServer(config, deps, options);
  realtime.attach(http);
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws/v1/realtime`;
  const clients: TestWsClient[] = [];

  return {
    config,
    deps,
    realtime,
    origin,
    wsUrl,
    async connect(options: ConnectOptions = { headers: DEV_AUTH }, url = wsUrl): Promise<TestWsClient> {
      const client = await TestWsClient.connect(url, options);
      clients.push(client);
      return client;
    },
    /** Connects and consumes the welcome message. */
    async connectReady(options: ConnectOptions = { headers: DEV_AUTH }) {
      const client = await this.connect(options);
      const welcome = await client.next("welcome");
      return { client, welcome };
    },
    async close(): Promise<void> {
      await Promise.all(clients.map((client) => client.dispose()));
      await realtime.close(500);
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

type TestServer = Awaited<ReturnType<typeof startServer>>;

async function rejection(promise: Promise<unknown>): Promise<UpgradeRejection> {
  try {
    await promise;
  } catch (error) {
    if (typeof error === "object" && error !== null && "statusCode" in error) return error as UpgradeRejection;
    throw error;
  }
  assert.fail("expected the upgrade to be rejected");
}

describe("Realtime WebSocket: connection and handshake", () => {
  let server: TestServer;
  before(async () => {
    server = await startServer();
  });
  after(() => server.close());

  it("accepts an authenticated client and sends a welcome message", async () => {
    const client = await server.connect({ headers: { ...DEV_AUTH, "X-Request-Id": "trace-abc-12345" } });
    const welcome = await client.next("welcome");
    assert.equal(welcome.payload.user.id, "caller-1");
    assert.deepEqual(welcome.payload.user.roles, ["patient"]);
    assert.equal(welcome.payload.requestId, "trace-abc-12345", "correlation ID is propagated");
    assert.match(welcome.payload.connectionId, /^[0-9a-f-]{36}$/);
    assert.equal(welcome.payload.protocolVersion, 1);
    assert.deepEqual(welcome.payload.limits, { maxMessageBytes: 65536, maxMessages: 100, windowMs: 1000 });
    await client.dispose();
  });

  it("answers ping with pong and echo with echo, keeping the message id", async () => {
    const { client } = await server.connectReady();
    client.send({ type: "ping", id: "p1", payload: { clientTime: 123 } });
    const pong = await client.next("pong");
    assert.equal(pong.id, "p1");
    assert.equal(pong.payload.clientTime, 123);
    assert.ok(!Number.isNaN(Date.parse(pong.payload.serverTime)));

    client.send({ type: "echo", id: "e1", payload: { text: "hello" } });
    assert.deepEqual(await client.next("echo"), { type: "echo", id: "e1", payload: { text: "hello" } });
    await client.dispose();
  });

  it("rejects an origin that is not an allowed CORS origin (403), allows configured and absent origins", async () => {
    const denied = await rejection(server.connect({ headers: DEV_AUTH, origin: "https://evil.example" }));
    assert.equal(denied.statusCode, 403);
    assert.equal(denied.body.error.code, "FORBIDDEN");

    const browser = await server.connect({ headers: DEV_AUTH, origin: "http://localhost:5173" });
    const serverSide = await server.connect({ headers: DEV_AUTH });
    await Promise.all([browser.next("welcome"), serverSide.next("welcome")]);
    await Promise.all([browser.dispose(), serverSide.dispose()]);
  });

  it("rejects missing or invalid credentials with 401 before the WebSocket exists", async () => {
    const missing = await rejection(server.connect({}));
    assert.equal(missing.statusCode, 401);
    assert.equal(missing.body.error.code, "UNAUTHORIZED");
    assert.equal(missing.headers["www-authenticate"], "Bearer");
    assert.match(String(missing.headers["x-request-id"]), /^[0-9a-f-]{36}$/);
    assert.equal(missing.body.error.requestId, missing.headers["x-request-id"]);

    const badRole = await rejection(server.connect({ headers: { "X-Dev-User-Id": "u1", "X-Dev-User-Roles": "superuser" } }));
    assert.equal(badRole.statusCode, 401);
    assert.equal(server.deps.connectionManager.size, 0);
  });

  it("rejects upgrades on any other path with 404", async () => {
    for (const path of ["/ws/v1/other", "/api/v1/health", "/ws/v1/realtime/extra"]) {
      const result = await rejection(server.connect({ headers: DEV_AUTH }, `${server.wsUrl.replace("/ws/v1/realtime", "")}${path}`));
      assert.equal(result.statusCode, 404, path);
      assert.equal(result.body.error.code, "ROUTE_NOT_FOUND");
    }
  });

  it("a normal client close (1000) removes the connection from the registry", async () => {
    const { client } = await server.connectReady();
    assert.equal(server.deps.connectionManager.size, 1);
    client.socket.close(1000, "bye");
    assert.equal((await client.closed).code, 1000);
    await waitFor(() => server.deps.connectionManager.size === 0, 2000, "registry cleanup");
  });
});

describe("Realtime WebSocket: message protocol errors", () => {
  let server: TestServer;
  before(async () => {
    server = await startServer({ REALTIME_MAX_MESSAGE_BYTES: "1024" });
  });
  after(() => server.close());

  it("invalid JSON gets an error message and the connection stays open", async () => {
    const { client } = await server.connectReady();
    client.send("{not json");
    const error = await client.next("error");
    assert.equal(error.payload.code, "INVALID_JSON");
    client.send({ type: "ping" });
    assert.equal((await client.next("pong")).type, "pong");
    await client.dispose();
  });

  it("schema errors, unknown types and binary frames get specific error codes", async () => {
    const { client } = await server.connectReady();

    client.send({ type: "echo", id: "m1", payload: {} });
    const invalid = await client.next("error");
    assert.equal(invalid.id, "m1", "errors reference the offending message");
    assert.equal(invalid.payload.code, "VALIDATION_ERROR");
    assert.ok(invalid.payload.details.issues.length > 0);

    client.send({ type: "dance", id: "m2", payload: {} });
    const unknown = await client.next("error");
    assert.equal(unknown.payload.code, "BAD_REQUEST");
    assert.deepEqual(unknown.payload.details.supportedTypes, ["ping", "echo", "subscribe", "unsubscribe", "audio.simulated"]);

    client.send({ payload: {} });
    assert.equal((await client.next("error")).payload.code, "VALIDATION_ERROR");

    client.socket.send(Buffer.from([1, 2, 3]), { binary: true });
    assert.equal((await client.next("error")).payload.code, "UNSUPPORTED_MEDIA_TYPE");
    await client.dispose();
  });

  it("repeated violations close the connection with 1008", async () => {
    const { client } = await server.connectReady();
    for (let i = 0; i < 5; i += 1) client.send("garbage");
    const { code, reason } = await client.closed;
    assert.equal(code, 1008);
    assert.equal(reason, "Too many invalid messages");
  });

  it("a message larger than REALTIME_MAX_MESSAGE_BYTES closes the connection with 1009", async () => {
    const { client } = await server.connectReady();
    client.send({ type: "echo", payload: { text: "x".repeat(900) + "y".repeat(200) } });
    assert.equal((await client.closed).code, 1009);
  });
});

describe("Realtime WebSocket: limits", () => {
  it("per-connection message rate limit: excess dropped with an error, flooding closes with 1008", async () => {
    const server = await startServer({ REALTIME_RATE_LIMIT_MAX_MESSAGES: "5", REALTIME_RATE_LIMIT_WINDOW_MS: "10000" });
    try {
      const { client } = await server.connectReady();
      for (let i = 0; i < 6; i += 1) client.send({ type: "ping", id: `p${i}` });
      for (let i = 0; i < 5; i += 1) assert.equal((await client.next("pong")).id, `p${i}`);
      const limited = await client.next("error");
      assert.equal(limited.payload.code, "TOO_MANY_REQUESTS");
      assert.ok(limited.payload.details.retryAfterMs > 0);

      for (let i = 0; i < 5; i += 1) client.send({ type: "ping" });
      const { code, reason } = await client.closed;
      assert.equal(code, 1008);
      assert.equal(reason, "Message rate limit exceeded");
    } finally {
      await server.close();
    }
  });

  it("max connections: extra upgrades get 503 with Retry-After until a slot frees up", async () => {
    const server = await startServer({ REALTIME_MAX_CONNECTIONS: "2" });
    try {
      const first = await server.connectReady();
      await server.connectReady();
      const full = await rejection(server.connect());
      assert.equal(full.statusCode, 503);
      assert.equal(full.body.error.code, "SERVICE_UNAVAILABLE");
      assert.equal(full.headers["retry-after"], "5");

      await first.client.dispose();
      await waitFor(() => server.deps.connectionManager.size === 1, 2000, "slot to free up");
      await server.connectReady();
    } finally {
      await server.close();
    }
  });
});

describe("Realtime WebSocket: heartbeat", () => {
  let server: TestServer;
  before(async () => {
    server = await startServer({ REALTIME_HEARTBEAT_INTERVAL_MS: "100" });
  });
  after(() => server.close());

  it("terminates a client that stops answering pings, keeps a healthy one", async () => {
    const healthy = await server.connectReady();
    const dead = await server.connectReady({ headers: DEV_AUTH, autoPong: false });

    const { code } = await dead.client.closed;
    assert.equal(code, 1006, "terminated without a close frame");
    await waitFor(() => server.deps.connectionManager.size === 1, 1000, "dead client removal");

    await new Promise((resolve) => setTimeout(resolve, 350)); // several more heartbeat rounds
    assert.equal(healthy.client.socket.readyState, healthy.client.socket.OPEN);
    assert.equal(server.deps.connectionManager.size, 1);
  });
});

describe("Realtime WebSocket: channels and diagnostics", () => {
  let server: TestServer;
  before(async () => {
    server = await startServer();
  });
  after(() => server.close());

  it("delivers channel messages only to subscribers", async () => {
    const subscriber = await server.connectReady();
    const bystander = await server.connectReady();

    subscriber.client.send({ type: "subscribe", id: "s1", payload: { channel: "calls" } });
    assert.deepEqual(await subscriber.client.next("subscribed"), { type: "subscribed", id: "s1", payload: { channel: "calls" } });

    const res = await request(`${server.origin}/api/v1/diagnostics/realtime/broadcast`, {
      method: "POST",
      body: { channel: "calls", data: { event: "call.started", callId: "c1" } },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.delivered, 1);

    const message = await subscriber.client.next("channel.message");
    assert.equal(message.payload.channel, "calls");
    assert.deepEqual(message.payload.data, { event: "call.started", callId: "c1" });

    // A ping round trip proves the bystander has processed everything sent before it.
    bystander.client.send({ type: "ping" });
    await bystander.client.next("pong");
    assert.equal(bystander.client.pending.length, 0, "non-subscriber received nothing");

    subscriber.client.send({ type: "unsubscribe", payload: { channel: "calls" } });
    await subscriber.client.next("unsubscribed");
    assert.equal(server.deps.connectionManager.broadcast("calls", { event: "x" }), 0);

    subscriber.client.send({ type: "subscribe", payload: { channel: "Bad Name!" } });
    assert.equal((await subscriber.client.next("error")).payload.code, "VALIDATION_ERROR");
    await Promise.all([subscriber.client.dispose(), bystander.client.dispose()]);
  });

  it("GET /diagnostics/realtime lists connections with counters but no message contents", async () => {
    const { client, welcome } = await server.connectReady();
    client.send({ type: "subscribe", payload: { channel: "alerts" } });
    await client.next("subscribed");
    client.send({ type: "echo", payload: { text: "private-words-123" } });
    await client.next("echo");

    const res = await request(`${server.origin}/api/v1/diagnostics/realtime`);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.activeConnections, 1);
    assert.deepEqual(res.body.data.channels, [{ channel: "alerts", subscribers: 1 }]);
    const summary = res.body.data.connections[0];
    assert.equal(summary.connectionId, welcome.payload.connectionId);
    assert.equal(summary.userId, "caller-1");
    assert.deepEqual(summary.channels, ["alerts"]);
    assert.equal(summary.messagesReceived, 2);
    assert.equal(res.text.includes("private-words-123"), false);
    await client.dispose();
  });
});

describe("Realtime WebSocket: simulated audio stream", () => {
  let server: TestServer;
  before(async () => {
    server = await startServer();
  });
  after(() => server.close());

  const frame = (sequence: number) => ({ type: "audio.simulated", payload: { sequence, chunk: SILENT_FRAME } });

  it("acks every 10 frames and detects gaps, duplicates and late frames", async () => {
    const { client } = await server.connectReady();
    for (const sequence of [0, 1, 2, 4, 4, 5, 6, 7, 8, 9]) client.send(frame(sequence));
    const first = await client.next("audio.ack");
    assert.equal(first.payload.framesReceived, 10);
    assert.equal(first.payload.bytesReceived, 1600);
    assert.equal(first.payload.lastSequence, 9);
    assert.equal(first.payload.gaps, 1);
    assert.equal(first.payload.missingFrames, 1, "frame 3 is missing");
    assert.equal(first.payload.duplicates, 1, "frame 4 arrived twice");

    for (const sequence of [3, 10, 11, 12, 13, 14, 15, 16, 17, 18]) client.send(frame(sequence));
    const second = await client.next("audio.ack");
    assert.equal(second.payload.framesReceived, 20);
    assert.equal(second.payload.lateFrames, 1);
    assert.equal(second.payload.missingFrames, 0, "the late frame filled the gap");
    assert.equal(second.payload.lastSequence, 18);
    await client.dispose();
  });

  it("rejects invalid audio frames", async () => {
    const { client } = await server.connectReady();
    client.send({ type: "audio.simulated", payload: { sequence: 0, chunk: "not base64!" } });
    assert.equal((await client.next("error")).payload.code, "VALIDATION_ERROR");
    client.send({ type: "audio.simulated", payload: { sequence: -1, chunk: SILENT_FRAME } });
    assert.equal((await client.next("error")).payload.code, "VALIDATION_ERROR");
    await client.dispose();
  });
});

describe("Realtime WebSocket: failures and shutdown", () => {
  it("an unexpected handler error sends a generic error and closes with 1011", async () => {
    const router = new MessageRouter().on(pingMessageSchema, () => {
      throw new Error("database exploded");
    });
    const server = await startServer({}, { router });
    try {
      const { client } = await server.connectReady();
      client.send({ type: "ping" });
      const error = await client.next("error");
      assert.equal(error.payload.code, "INTERNAL_SERVER_ERROR");
      assert.doesNotMatch(error.payload.message, /database exploded/);
      assert.equal((await client.closed).code, 1011);
    } finally {
      await server.close();
    }
  });

  it("graceful shutdown closes every client with 1001 and refuses new upgrades", async () => {
    const server = await startServer();
    try {
      const a = await server.connectReady();
      const b = await server.connectReady();
      await server.realtime.close();
      assert.deepEqual(await a.client.closed, { code: 1001, reason: "Server shutting down" });
      assert.equal((await b.client.closed).code, 1001);
      assert.equal(server.deps.connectionManager.size, 0);

      const refused = await rejection(server.connect());
      assert.equal(refused.statusCode, 503);
    } finally {
      await server.close();
    }
  });
});

describe("Realtime WebSocket: production restrictions", () => {
  let server: TestServer;
  before(async () => {
    server = await startServer({ NODE_ENV: "production", CORS_ORIGIN: "https://app.example.com", ...PRODUCTION_DB_ENV });
  });
  after(() => server.close());

  it("mock headers do not authenticate in production (fail closed, same as HTTP routes)", async () => {
    const result = await rejection(server.connect({ headers: DEV_AUTH, origin: "https://app.example.com" }));
    assert.equal(result.statusCode, 401);
  });

  it("still enforces the origin allow-list", async () => {
    const result = await rejection(server.connect({ headers: DEV_AUTH, origin: "http://localhost:5173" }));
    assert.equal(result.statusCode, 403);
  });

  it("does not expose realtime diagnostics", async () => {
    assert.equal((await request(`${server.origin}/api/v1/diagnostics/realtime`)).status, 404);
    const broadcast = await request(`${server.origin}/api/v1/diagnostics/realtime/broadcast`, {
      method: "POST",
      body: { channel: "calls", data: {} },
    });
    assert.equal(broadcast.status, 404);
  });
});
