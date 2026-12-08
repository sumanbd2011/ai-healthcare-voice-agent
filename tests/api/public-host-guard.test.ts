import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { after, before, describe, it } from "node:test";

import { asUser, startRealtimeTestServer } from "../helpers/realtime-server.js";
import { PRODUCTION_ENV } from "../helpers/production-env.js";
import type { UpgradeRejection } from "../helpers/ws-client.js";

process.env["LOG_LEVEL"] = "error";
const { loadConfig } = await import("../../src/config/index.js");
const { createPublicHostPolicy } = await import("../../src/middleware/public-host-guard.middleware.js");
const { twilioSignature } = await import("../../src/modules/telephony/twilio-signature.js");
const { fakeSid } = await import("../../src/modules/telephony/simulator/twilio-webhook-simulator.js");
const { TwilioMediaSimulator } = await import("../../src/modules/telephony/simulator/twilio-media-simulator.js");
const { readConnectStream } = await import("../../src/modules/telephony/simulator/twiml-reader.js");

const ACCOUNT_SID = `AC${"1".repeat(32)}`;
const AUTH_TOKEN = "test-twilio-auth-token-0123456789abcdef";
/** The tunnel: ngrok forwards requests for this host to the local server, Host header kept. */
const PUBLIC_HOST = "clinic-test.ngrok-free.app";
const PUBLIC_BASE_URL = `https://${PUBLIC_HOST}`;
const VOICE = "/api/v1/telephony/twilio/voice";
const STATUS = "/api/v1/telephony/twilio/status";
const STAFF = asUser("dev-staff-1", "staff");

interface RawResponse {
  status: number;
  body: string;
}

/** node:http, not fetch: fetch never lets a test choose the Host header. */
function raw(origin: string, path: string, { method = "GET", headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${origin}${path}`, { method, headers }, (res) => {
      let text = "";
      res.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

/** A bare WebSocket upgrade request (any path spelling): the status the server answers with, 101 if accepted. */
function rawUpgrade(origin: string, path: string, headers: Record<string, string>): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${origin}${path}`, {
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers },
    });
    req.on("response", (res) => {
      let text = "";
      res.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      resolve({ status: 101, body: "" });
    });
    req.on("error", reject);
    req.end();
  });
}

const THROUGH_TUNNEL = { Host: PUBLIC_HOST, "X-Forwarded-For": "203.0.113.7", "X-Forwarded-Proto": "https" };

function voiceForm(callSid: string): { body: string; signature: string } {
  const params = { AccountSid: ACCOUNT_SID, CallSid: callSid, CallStatus: "ringing", Direction: "inbound", From: "+15555550123", To: "+15555550100" };
  return { body: new URLSearchParams(params).toString(), signature: twilioSignature(AUTH_TOKEN, `${PUBLIC_BASE_URL}${VOICE}`, Object.entries(params)) };
}

describe("tunnel guard: through the public host only Twilio's webhooks and Media Streams are reachable", () => {
  let server: Awaited<ReturnType<typeof startRealtimeTestServer>>;

  before(async () => {
    server = await startRealtimeTestServer({ env: { TWILIO_ACCOUNT_SID: ACCOUNT_SID, TWILIO_AUTH_TOKEN: AUTH_TOKEN, PUBLIC_BASE_URL, TRUST_PROXY_HOPS: "1" } });
  });
  after(() => server.close());

  const throughTunnel = (path: string, options: { method?: string; headers?: Record<string, string> } = {}) =>
    raw(server.origin, path, { ...options, headers: { ...THROUGH_TUNNEL, ...options.headers } });

  it("everything else on the public host is the ordinary 404: API, health, mock sign-in, docs, diagnostics, /dev/chat, tickets, preflight", async () => {
    const attempts: [string, string, Record<string, string>?][] = [
      ["GET", "/"],
      ["GET", "/api/v1/doctors", STAFF],
      ["GET", "/api/v1/me", STAFF],
      ["GET", "/api/v1/calls", STAFF],
      ["POST", "/api/v1/realtime/tickets", STAFF],
      ["GET", "/api/v1/health"],
      ["GET", "/api/v1/health/live"],
      ["GET", "/api/v1/docs/"],
      ["GET", "/api/v1/docs/openapi.json"],
      ["GET", "/api/v1/diagnostics/event-loop"],
      ["GET", "/dev/chat/"],
      ["POST", "/api/v1/webhooks/demo"],
      ["OPTIONS", "/api/v1/doctors", { Origin: "https://evil.example", "Access-Control-Request-Method": "GET" }],
      // Only the exact webhook paths: no case or trailing-slash variants, no other Twilio paths.
      ["POST", "/api/v1/telephony/twilio/voice/"],
      ["POST", "/API/V1/telephony/twilio/voice"],
      ["POST", "/api/v1/telephony/twilio/other"],
    ];
    for (const [method, path, headers] of attempts) {
      const res = await throughTunnel(path, { method, ...(headers === undefined ? {} : { headers }) });
      assert.equal(res.status, 404, `${method} ${path}`);
      const body = JSON.parse(res.body) as { success: boolean; error: { code: string } };
      assert.deepEqual([body.success, body.error.code], [false, "ROUTE_NOT_FOUND"], `${method} ${path}`);
    }
  });

  it("the 404 looks exactly like an unknown path's: the tunnel reveals nothing", async () => {
    const blocked = JSON.parse((await throughTunnel("/api/v1/doctors", { headers: STAFF })).body) as Record<string, unknown>;
    const unknown = JSON.parse((await raw(server.origin, "/api/v1/doctorz", { headers: STAFF })).body) as Record<string, unknown>;
    assert.deepEqual(Object.keys(blocked).sort(), Object.keys(unknown).sort());
    assert.equal(blocked["message"], "Route GET /api/v1/doctors not found");
  });

  it("the same request from this machine (Host: 127.0.0.1, no proxy headers) works as before", async () => {
    assert.equal((await raw(server.origin, "/api/v1/doctors", { headers: STAFF })).status, 200);
    assert.equal((await raw(server.origin, "/api/v1/health/live")).status, 200);
    assert.equal((await raw(server.origin, "/api/v1/me", { headers: { ...STAFF, Host: "localhost:3000" } })).status, 200);
    assert.equal((await raw(server.origin, "/api/v1/me", { headers: { ...STAFF, Host: "[::1]:3000" } })).status, 200);
  });

  it("fail closed: proxy headers on a localhost Host (ngrok --host-header=rewrite), another host, the public host in any case → 404", async () => {
    const cases: Record<string, string>[] = [
      { Host: "localhost:3000", "X-Forwarded-For": "203.0.113.7" },
      { Host: "127.0.0.1", Forwarded: "for=203.0.113.7" },
      { Host: "localhost", "X-Forwarded-Host": PUBLIC_HOST },
      { Host: "192.168.1.20:3000" },
      { Host: PUBLIC_HOST.toUpperCase() },
      { Host: PUBLIC_HOST },
    ];
    for (const headers of cases) {
      assert.equal((await raw(server.origin, "/api/v1/doctors", { headers: { ...STAFF, ...headers } })).status, 404, JSON.stringify(headers));
    }
  });

  it("Twilio's webhooks still work through the tunnel: signed incoming call → TwiML, status callback → 204", async () => {
    const callSid = fakeSid("CA");
    const { body, signature } = voiceForm(callSid);
    const form = { "Content-Type": "application/x-www-form-urlencoded", "X-Twilio-Signature": signature };
    const voice = await raw(server.origin, VOICE, { method: "POST", headers: { ...THROUGH_TUNNEL, ...form }, body });
    assert.equal(voice.status, 200, voice.body);
    assert.match(voice.body, /<Connect><Stream url="wss:\/\/clinic-test\.ngrok-free\.app\/ws\/v1\/twilio\/media">/);

    const statusParams = { AccountSid: ACCOUNT_SID, CallSid: callSid, CallStatus: "completed", Direction: "inbound", From: "+15555550123", To: "+15555550100", CallDuration: "3" };
    const status = await raw(server.origin, STATUS, {
      method: "POST",
      headers: { ...THROUGH_TUNNEL, "Content-Type": "application/x-www-form-urlencoded", "X-Twilio-Signature": twilioSignature(AUTH_TOKEN, `${PUBLIC_BASE_URL}${STATUS}`, Object.entries(statusParams)) },
      body: new URLSearchParams(statusParams).toString(),
    });
    assert.equal(status.status, 204, status.body);
  });

  it("WebSockets through the tunnel: the realtime endpoint → 404 at the upgrade; Media Streams still streams", async () => {
    const refused = await server.connect({ headers: { ...STAFF, ...THROUGH_TUNNEL } }).then(
      () => assert.fail("the realtime upgrade through the tunnel must be refused"),
      (error: UpgradeRejection) => error,
    );
    assert.deepEqual([refused.statusCode, (refused.body as { error: { code: string } }).error.code], [404, "ROUTE_NOT_FOUND"]);
    // From this machine the realtime endpoint still opens.
    (await server.connectAs("dev-staff-1", "staff")).socket.close();

    const callSid = fakeSid("CA");
    const { body, signature } = voiceForm(callSid);
    const voice = await raw(server.origin, VOICE, { method: "POST", headers: { ...THROUGH_TUNNEL, "Content-Type": "application/x-www-form-urlencoded", "X-Twilio-Signature": signature }, body });
    const stream = readConnectStream(voice.body);
    assert.ok(stream !== null, voice.body);
    const media = await TwilioMediaSimulator.connect({
      targetUrl: server.mediaUrl,
      streamUrl: stream.url,
      accountSid: ACCOUNT_SID,
      authToken: AUTH_TOKEN,
      callSid,
      customParameters: stream.parameters,
      headers: { Host: PUBLIC_HOST, "X-Forwarded-For": "203.0.113.7" },
    });
    media.sendConnected();
    media.sendStart();
    media.sendStop();
    assert.deepEqual(await media.closed, { code: 1000, reason: "Stream stopped" });
  });

  it("WebSocket path spellings: dot segments, encoded dots and backslashes are normalized the same way by the guard and the router", async () => {
    // Each spelling means /ws/v1/realtime once normalized (WHATWG URL rules): refused through the tunnel.
    for (const path of ["/ws/v1/twilio/media/../../realtime", "/ws/v1/twilio/media/%2e%2e/%2E%2E/realtime", "/ws/v1/twilio/media\\..\\..\\realtime", "/ws/v1/twilio/media/./../../realtime"]) {
      const answer = await rawUpgrade(server.origin, path, { ...STAFF, ...THROUGH_TUNNEL });
      assert.equal(answer.status, 404, path);
      assert.equal((JSON.parse(answer.body) as { error: { code: string } }).error.code, "ROUTE_NOT_FOUND", path);
    }
    // Control: from this machine the same spelling opens the realtime endpoint, so the 404s above
    // come from the guard (it normalized the path), not from an unknown path.
    assert.equal((await rawUpgrade(server.origin, "/ws/v1/twilio/media/%2e%2e/%2E%2E/realtime", STAFF)).status, 101);
    // A spelling that means the Media Streams path reaches Media Streams, which still demands
    // Twilio's signature: 401, never the realtime endpoint.
    for (const path of ["/ws/v1/realtime/../twilio/media", "/ws/v1/realtime/%2e%2e/twilio/media"]) {
      const answer = await rawUpgrade(server.origin, path, THROUGH_TUNNEL);
      assert.equal(answer.status, 401, path);
    }
    // An encoded slash is not a separator: an unknown path.
    assert.equal((await rawUpgrade(server.origin, "/ws/v1/twilio/media%2f..%2f..%2frealtime", THROUGH_TUNNEL)).status, 404);
  });
});

describe("tunnel guard: when it is off", () => {
  it("off without a tunnel (PUBLIC_BASE_URL defaults to localhost) and in production; on for a public host in development", () => {
    const local = createPublicHostPolicy(loadConfig({ NODE_ENV: "development", LOG_LEVEL: "error" }));
    assert.equal(local.active, false);
    assert.equal(local.isPublic({ host: PUBLIC_HOST, "x-forwarded-for": "203.0.113.7" }), false);

    const production = createPublicHostPolicy(
      loadConfig({ ...PRODUCTION_ENV, TWILIO_ACCOUNT_SID: ACCOUNT_SID, TWILIO_AUTH_TOKEN: AUTH_TOKEN, PUBLIC_BASE_URL: "https://voice.clinic.example" }),
    );
    assert.equal(production.active, false);

    const tunnel = createPublicHostPolicy(loadConfig({ NODE_ENV: "development", LOG_LEVEL: "error", PUBLIC_BASE_URL }));
    assert.deepEqual([tunnel.active, tunnel.publicHost], [true, PUBLIC_HOST]);
    assert.equal(tunnel.isPublic({ host: "localhost:3000" }), false);
    assert.equal(tunnel.isPublic({ host: "127.0.0.1:3000" }), false);
    assert.equal(tunnel.isPublic({ host: "api.localhost:3000" }), false);
    assert.equal(tunnel.isPublic({}), true); // no Host at all: fail closed
    assert.equal(tunnel.isPublic({ host: "bad host" }), true);
    assert.equal(tunnel.isPublic({ host: "localhost:3000", "x-real-ip": "203.0.113.7" }), true);
  });

  it("without a tunnel nothing changes: any Host and proxy headers reach the API as before", async () => {
    const server = await startRealtimeTestServer();
    try {
      const res = await raw(server.origin, "/api/v1/doctors", { headers: { ...STAFF, Host: "dev-box.example", "X-Forwarded-For": "203.0.113.7" } });
      assert.equal(res.status, 200);
    } finally {
      await server.close();
    }
  });
});
