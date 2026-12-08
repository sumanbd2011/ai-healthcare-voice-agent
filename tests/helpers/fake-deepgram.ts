import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { WebSocketServer, type WebSocket } from "ws";

/** One connection the fake server accepted, with everything the client sent on it. */
export interface FakeDeepgramConnection {
  readonly socket: WebSocket;
  readonly authorization: string | undefined;
  readonly query: URLSearchParams;
  /** Binary frames (audio), concatenated in arrival order. */
  audio(): Buffer;
  /** Text frames (control messages: KeepAlive, CloseStream), parsed. */
  readonly controls: { type: string }[];
  /** Sends a server message (a fixture message object). */
  send(message: unknown): void;
  readonly closed: Promise<number>;
}

export interface FakeDeepgram {
  readonly url: string;
  readonly connections: FakeDeepgramConnection[];
  /** Handshakes answered so far (refused ones included). */
  readonly handshakes: number;
  /** Next handshakes are refused with this status (null = accept). */
  refuseWith(status: number | null): void;
  /** Resolves when the n-th connection (1-based) is accepted. */
  connection(n: number): Promise<FakeDeepgramConnection>;
  close(): Promise<void>;
}

/**
 * A local stand-in for wss://api.deepgram.com/v1/listen (DEEPGRAM_LISTEN_URL=ws://127.0.0.1:<port>/v1/listen):
 * records the Authorization header, the query and every frame, and lets the test speak as Deepgram.
 * On CloseStream it closes the connection like the real service (after any messages the test queued).
 */
export async function startFakeDeepgram(options: { autoPong?: boolean } = {}): Promise<FakeDeepgram> {
  const http: Server = createServer((_req, res) => {
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ noServer: true, autoPong: options.autoPong ?? true });
  const connections: FakeDeepgramConnection[] = [];
  const waiters = new Map<number, (connection: FakeDeepgramConnection) => void>();
  let refuseStatus: number | null = null;
  let handshakes = 0;

  http.on("upgrade", (req, socket, head) => {
    handshakes += 1;
    if (refuseStatus !== null) {
      socket.end(`HTTP/1.1 ${refuseStatus} Refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const chunks: Buffer[] = [];
      const controls: { type: string }[] = [];
      const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
      const connection: FakeDeepgramConnection = {
        socket: ws,
        authorization: req.headers.authorization,
        query: new URL(req.url ?? "/", "http://fake").searchParams,
        audio: () => Buffer.concat(chunks),
        controls,
        send: (message) => ws.send(JSON.stringify(message)),
        closed,
      };
      ws.on("message", (data, isBinary) => {
        const buffer = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
        if (isBinary) {
          chunks.push(buffer);
          return;
        }
        const control = JSON.parse(buffer.toString("utf8")) as { type: string };
        controls.push(control);
        if (control.type === "CloseStream") ws.close(1000);
      });
      connections.push(connection);
      waiters.get(connections.length)?.(connection);
    });
  });

  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;

  return {
    url: `ws://127.0.0.1:${port}/v1/listen`,
    connections,
    get handshakes() {
      return handshakes;
    },
    refuseWith(status) {
      refuseStatus = status;
    },
    connection(n) {
      const existing = connections[n - 1];
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise((resolve) => waiters.set(n, resolve));
    },
    async close() {
      for (const client of wss.clients) client.terminate();
      wss.close();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}
