import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import type { AppDependencies } from "../../src/dependencies.js";
import type { AppMessageRouterOptions } from "../../src/realtime-router.js";
import type { WebSocketEndpointOptions } from "../../src/websocket-endpoints.js";
import { FETCH_BLOCKED_PORTS, request } from "./http.js";
import { TestWsClient, type ConnectOptions } from "./ws-client.js";

export interface RealtimeTestServerOptions {
  env?: Record<string, string>;
  overrides?: Partial<AppDependencies>;
  /** Passed to createAppMessageRouter (e.g. an injected clock). */
  routerOptions?: AppMessageRouterOptions;
  /** Media Streams test hooks (timeouts, an audio handler). */
  media?: WebSocketEndpointOptions["media"];
}

/** Mock-auth headers for a user (development only). */
export const asUser = (id: string, roles = "patient") => ({ "X-Dev-User-Id": id, "X-Dev-User-Roles": roles });

/**
 * A real HTTP + WebSocket server on a random port with the full app message router
 * (core + chat) and Twilio Media Streams, wired like src/server.ts.
 * src modules are imported lazily, so each test file can set LOG_LEVEL first.
 */
export async function startRealtimeTestServer({ env = {}, overrides = {}, routerOptions = {}, media = {} }: RealtimeTestServerOptions = {}) {
  const { createApp } = await import("../../src/app.js");
  const { loadConfig } = await import("../../src/config/index.js");
  const { createDependencies } = await import("../../src/dependencies.js");
  const { createAppMessageRouter } = await import("../../src/realtime-router.js");
  const { createWebSocketEndpoints } = await import("../../src/websocket-endpoints.js");

  // The voice agent answers development calls by default; tests about calls opt in with AGENT_ON_CALLS: "true".
  const config = loadConfig({ NODE_ENV: "development", LOG_LEVEL: "error", RATE_LIMIT_MAX_REQUESTS: "100000", AGENT_ON_CALLS: "false", ...env });
  const deps = createDependencies(config, overrides);
  const http = createServer(createApp(config, deps));
  const websockets = createWebSocketEndpoints(config, deps, { router: createAppMessageRouter(config, deps, routerOptions), media });
  websockets.attach(http);
  // A random port fetch() refuses ("bad port") is replaced: listen again until it is a usable one.
  do {
    if (http.listening) await new Promise<void>((resolve) => http.close(() => resolve()));
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  } while (FETCH_BLOCKED_PORTS.has((http.address() as AddressInfo).port));
  const { port } = http.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws/v1/realtime`;
  const mediaUrl = `ws://127.0.0.1:${port}/ws/v1/twilio/media`;
  const clients: TestWsClient[] = [];

  const server = {
    config,
    deps,
    origin,
    wsUrl,
    mediaUrl,
    websockets,
    api: `${origin}/api/v1`,

    async connect(options: ConnectOptions, url = wsUrl): Promise<TestWsClient> {
      const client = await TestWsClient.connect(url, options);
      clients.push(client);
      return client;
    },

    /** Connects with mock headers and consumes the welcome message. */
    async connectAs(userId: string, roles = "patient"): Promise<TestWsClient> {
      const client = await server.connect({ headers: asUser(userId, roles) });
      await client.next("welcome");
      return client;
    },

    async issueTicket(userId: string, roles = "patient"): Promise<string> {
      const res = await request(`${server.api}/realtime/tickets`, { method: "POST", headers: asUser(userId, roles) });
      if (res.status !== 201) throw new Error(`ticket request failed: ${res.status}`);
      return res.body.data.ticket as string;
    },

    /** Creates a room over REST as `creator`; returns its id. */
    async createRoom(creator: string, memberIds: string[], type: "group" | "direct" = "group", name = "Test room"): Promise<string> {
      const res = await request(`${server.api}/chat/rooms`, {
        method: "POST",
        headers: asUser(creator),
        body: { name, type, memberIds },
      });
      if (res.status !== 201) throw new Error(`room creation failed: ${res.status} ${res.text}`);
      return res.body.data.id as string;
    },

    /** Sends chat.join and returns the chat.joined reply. */
    async join(client: TestWsClient, roomId: string, lastSequence?: number) {
      client.send({ type: "chat.join", id: `join-${roomId.slice(0, 8)}`, payload: { roomId, ...(lastSequence === undefined ? {} : { lastSequence }) } });
      return client.next("chat.joined");
    },

    async close(): Promise<void> {
      await Promise.all(clients.map((client) => client.dispose()));
      await websockets.close(500);
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
  return server;
}

export type RealtimeTestServer = Awaited<ReturnType<typeof startRealtimeTestServer>>;
