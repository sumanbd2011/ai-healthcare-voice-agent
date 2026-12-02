import { WebSocket } from "ws";

/** A received server message (tests assert on its shape). */
export type WsMessage = { type: string; id?: string; payload: any };

export interface UpgradeRejection {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: any;
}

export interface ConnectOptions {
  headers?: Record<string, string>;
  origin?: string;
  /** false = never answer pings (simulates a dead/frozen client). */
  autoPong?: boolean;
}

/**
 * Small promise-based wrapper around a `ws` client: buffers incoming messages so
 * tests can `await client.next("pong")` without racing the network.
 */
export class TestWsClient {
  readonly socket: WebSocket;
  readonly closed: Promise<{ code: number; reason: string }>;
  private readonly inbox: WsMessage[] = [];
  private readonly waiters: { match: (m: WsMessage) => boolean; resolve: (m: WsMessage) => void }[] = [];

  private constructor(socket: WebSocket) {
    this.socket = socket;
    this.closed = new Promise((resolve) => {
      socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
    });
    socket.on("message", (data: Buffer) => {
      const message = JSON.parse(data.toString("utf8")) as WsMessage;
      const index = this.waiters.findIndex((waiter) => waiter.match(message));
      if (index >= 0) {
        const [waiter] = this.waiters.splice(index, 1);
        waiter?.resolve(message);
      } else {
        this.inbox.push(message);
      }
    });
  }

  /** Resolves once open; rejects with an UpgradeRejection if the server answers with HTTP. */
  static connect(url: string, { headers, origin, autoPong = true }: ConnectOptions = {}): Promise<TestWsClient> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, { headers, autoPong, ...(origin === undefined ? {} : { origin }) });
      const client = new TestWsClient(socket); // attach listeners before any message can arrive
      socket.once("open", () => resolve(client));
      socket.once("unexpected-response", (request, response) => {
        let text = "";
        response.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
        response.on("end", () => {
          request.destroy();
          reject({
            statusCode: response.statusCode ?? 0,
            headers: response.headers,
            body: text.length > 0 ? JSON.parse(text) : null,
          } satisfies UpgradeRejection);
        });
      });
      socket.once("error", reject);
    });
  }

  /** Next message (optionally of a given type; other types stay buffered). */
  next(type?: string, timeoutMs = 2000): Promise<WsMessage> {
    const match = (message: WsMessage) => type === undefined || message.type === type;
    const index = this.inbox.findIndex(match);
    if (index >= 0) return Promise.resolve(this.inbox.splice(index, 1)[0] as WsMessage);

    return new Promise((resolve, reject) => {
      const waiter = {
        match,
        resolve: (message: WsMessage) => {
          clearTimeout(timer);
          resolve(message);
        },
      };
      const timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error(`Timed out waiting for message ${type ?? "(any)"}`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  /** Messages received but not yet consumed by next(). */
  get pending(): readonly WsMessage[] {
    return this.inbox;
  }

  send(message: unknown): void {
    this.socket.send(typeof message === "string" ? message : JSON.stringify(message));
  }

  /** Closes (or kills) the socket and waits for it to be fully closed. Safe to call twice. */
  async dispose(): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) return;
    this.socket.terminate();
    await this.closed;
  }
}

export async function waitFor(condition: () => boolean, timeoutMs = 2000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
