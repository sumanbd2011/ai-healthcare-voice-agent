import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A stand-in for whisper.cpp's `whisper-server` (real HTTP on 127.0.0.1, random port): it parses
 * the multipart request like the real one and answers what the test scripted. Only the shapes we
 * saw from the real server are used (`{"text": ...}`, `verbose_json` segments/words, "Invalid
 * request" with 400, `GET /health` → `{"status":"ok"}`); see docs/phase-05/step-5.7.md.
 */

export interface FakeWhisperRequest {
  readonly path: string;
  readonly contentType: string;
  readonly fields: Readonly<Record<string, string>>;
  /** The uploaded `file` part. */
  readonly file: Buffer;
}

/** What to answer: a status + body (after `delayMs`: a slow model), or never answer (`hang`, for timeouts). */
export type FakeWhisperReply = { status: number; body: string; delayMs?: number } | { hang: true };

export interface FakeWhisper {
  readonly url: string;
  readonly requests: FakeWhisperRequest[];
  /** The next `/inference` answers, in order; when empty, `{"text":""}`. */
  reply(...replies: FakeWhisperReply[]): void;
  /** `GET /health` status (200 by default). */
  setHealth(status: number): void;
  close(): Promise<void>;
}

/** A `verbose_json` answer with one segment whose words all have probability `probability`. */
export function whisperAnswer(text: string, probability = 0.9): FakeWhisperReply {
  const words = text.split(/\s+/).filter((word) => word.length > 0).map((word) => ({ word: ` ${word}`, start: 0, end: 0, probability }));
  return { status: 200, body: JSON.stringify({ task: "transcribe", language: "english", text: ` ${text}\n`, segments: [{ id: 0, text, words }] }) };
}

function parseMultipart(body: Buffer, contentType: string): { fields: Record<string, string>; file: Buffer } {
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType);
  const marker = Buffer.from(`--${boundary?.[1] ?? boundary?.[2] ?? ""}`);
  const fields: Record<string, string> = {};
  let file = Buffer.alloc(0);
  let start = body.indexOf(marker);
  while (start !== -1) {
    const next = body.indexOf(marker, start + marker.length);
    if (next === -1) break;
    const part = body.subarray(start + marker.length + 2, next - 2); // skip CRLF after the marker and before the next
    const headerEnd = part.indexOf("\r\n\r\n");
    const headers = part.subarray(0, headerEnd).toString("utf8");
    const content = part.subarray(headerEnd + 4);
    const name = /name="([^"]+)"/.exec(headers)?.[1] ?? "";
    if (/filename="/.test(headers)) file = Buffer.from(content);
    else fields[name] = content.toString("utf8");
    start = next;
  }
  return { fields, file };
}

export async function startFakeWhisper(): Promise<FakeWhisper> {
  const requests: FakeWhisperRequest[] = [];
  const replies: FakeWhisperReply[] = [];
  const hanging = new Set<ServerResponse>();
  let health = 200;

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const path = new URL(request.url ?? "/", "http://fake").pathname;
    if (request.method === "GET" && path === "/health") {
      response.writeHead(health, { "Content-Type": "application/json" }).end(health === 200 ? '{"status":"ok"}' : '{"status":"loading model"}');
      return;
    }
    if (request.method !== "POST" || path !== "/inference") {
      response.writeHead(404, { "Content-Type": "text/plain" }).end("File Not Found");
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const contentType = request.headers["content-type"] ?? "";
    const { fields, file } = parseMultipart(Buffer.concat(chunks), contentType);
    requests.push({ path, contentType, fields, file });
    const reply = replies.shift() ?? { status: 200, body: '{"text":""}' };
    if ("hang" in reply) {
      hanging.add(response);
      return;
    }
    if (reply.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
    response.writeHead(reply.status, { "Content-Type": reply.status === 200 ? "application/json" : "text/plain" }).end(reply.body);
  };

  const server = createServer((request, response) => {
    void handle(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}/inference`,
    requests,
    reply: (...next) => replies.push(...next),
    setHealth: (status) => {
      health = status;
    },
    close: async () => {
      for (const response of hanging) response.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
