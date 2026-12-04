import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import type { Express } from "express";

export interface TestServer {
  /** e.g. http://127.0.0.1:54321 (no API prefix) */
  origin: string;
  close(): Promise<void>;
}

/**
 * Ports that fetch() refuses ("bad port", WHATWG Fetch spec), from 1024 up. Windows can hand out
 * any port from 1024 as an ephemeral one, so a random port may be one of these.
 */
export const FETCH_BLOCKED_PORTS: ReadonlySet<number> = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

function listenOnce(app: Express): Promise<Server> {
  return new Promise((resolve) => {
    const server: Server = app.listen(0, "127.0.0.1", () => resolve(server));
  });
}

/** Starts the app on a random free port, so tests never collide with a running dev server. */
export async function startTestServer(app: Express): Promise<TestServer> {
  let server = await listenOnce(app);
  while (FETCH_BLOCKED_PORTS.has((server.address() as AddressInfo).port)) {
    const blocked = server;
    server = await listenOnce(app); // take a new port first, so the blocked one can't come straight back
    await new Promise((done) => blocked.close(() => done(undefined)));
  }
  const { port } = server.address() as AddressInfo;
  const listening = server;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((done) => listening.close(() => done())),
  };
}

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  /** Objects are sent as JSON (Content-Type set automatically); strings are sent as-is. */
  body?: unknown;
}

export interface TestResponse<T> {
  status: number;
  headers: Headers;
  body: T;
  text: string;
}

// Defaults to `any` so tests can assert on response JSON without casting at every step;
// the assertions themselves are the type check here.
export async function request<T = any>(url: string, { method = "GET", headers = {}, body }: RequestOptions = {}): Promise<TestResponse<T>> {
  const finalHeaders = { ...headers };
  let payload: string | undefined;
  if (typeof body === "string") {
    payload = body;
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    finalHeaders["Content-Type"] ??= "application/json";
  }

  const response = await fetch(url, { method, headers: finalHeaders, body: payload });
  const text = await response.text();
  let parsed: unknown = null;
  if (text.length > 0 && response.headers.get("content-type")?.includes("application/json") === true) {
    parsed = JSON.parse(text);
  }
  return { status: response.status, headers: response.headers, body: parsed as T, text };
}
