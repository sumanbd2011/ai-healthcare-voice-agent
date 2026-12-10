/**
 * A fake OpenAI-compatible server for tests: real HTTP on 127.0.0.1 under `/v1`.
 * `POST /v1/chat/completions` answers with server-sent events from a script (e.g. fixtures/openai/*.json),
 * and `GET /v1/models/<id>` answers from a model list. It records every chat request (body and
 * Authorization header) and notices when a client goes away before the answer ends.
 */
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** One SSE event: a chunk object (sent as JSON) or a literal payload such as "[DONE]". */
export type FakeOpenAiEvent = Record<string, unknown> | string;

export interface FakeOpenAiReply {
  /** HTTP status (default 200). With an error status, `errorBody` (or a generic error) is sent instead of events. */
  status?: number;
  errorBody?: unknown;
  events?: readonly FakeOpenAiEvent[];
  /** Pause before each event (real time, a few ms in tests). */
  eventDelayMs?: number;
  /** Send each event in two TCP writes cut in the middle (tests the line reassembly). */
  splitEvents?: boolean;
  /** End lines with "\r\n" (allowed by the SSE format). */
  crlf?: boolean;
  /** Send this raw text first (comments, broken events …). */
  raw?: string;
  /** After the events, send nothing more and keep the connection open (until the client gives up). */
  hang?: boolean;
}

export interface FakeOpenAi {
  /** The base URL, ending in /v1 (what OPENAI_BASE_URL would be). */
  url: string;
  /** Parsed bodies of the chat requests, in order. */
  requests: Record<string, unknown>[];
  /** Authorization headers of every request (chat and models), in order. */
  authorizations: (string | undefined)[];
  /** Paths requested, in order. */
  paths: string[];
  /** Chat answers the client abandoned before the last event was written. */
  readonly abandoned: number;
  /** Replies for the next chat requests, in order (the last one repeats). Assigning starts from its first reply. */
  script: FakeOpenAiReply[];
  /** Models GET /v1/models/<id> knows. */
  models: string[];
  close(): Promise<void>;
}

/** The `events` of a fixture (fixtures/openai/<name>.json). */
export function openAiFixture(name: string): FakeOpenAiEvent[] {
  const body = JSON.parse(readFileSync(new URL(`../../fixtures/openai/${name}.json`, import.meta.url), "utf8")) as { events: FakeOpenAiEvent[] };
  return body.events;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function startFakeOpenAi(initialScript: FakeOpenAiReply[] = [], models: string[] = ["gpt-example"]): Promise<FakeOpenAi> {
  let abandoned = 0;
  let served = 0;
  let script = initialScript;
  const fake: FakeOpenAi = {
    url: "",
    requests: [],
    authorizations: [],
    paths: [],
    get abandoned() {
      return abandoned;
    },
    get script() {
      return script;
    },
    set script(next: FakeOpenAiReply[]) {
      script = next;
      served = 0;
    },
    models,
    close: async () => undefined,
  };
  const server: Server = createServer((req, res) => {
    void (async () => {
      fake.paths.push(req.url ?? "");
      fake.authorizations.push(req.headers.authorization);
      const model = req.method === "GET" && req.url?.startsWith("/v1/models/") === true ? decodeURIComponent(req.url.slice("/v1/models/".length)) : null;
      if (model !== null) {
        const known = fake.models.includes(model);
        res.writeHead(known ? 200 : 404, { "content-type": "application/json" });
        res.end(JSON.stringify(known ? { id: model, object: "model" } : { error: { message: `The model '${model}' does not exist`, type: "invalid_request_error", code: "model_not_found" } }));
        return;
      }
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      fake.requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      const reply = fake.script[Math.min(served, fake.script.length - 1)] ?? { events: [] };
      served += 1;
      if (reply.status !== undefined && reply.status !== 200) {
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(JSON.stringify(reply.errorBody ?? { error: { message: "scripted failure with private details", type: "server_error", param: null, code: null } }));
        return;
      }
      let finished = false;
      res.on("close", () => {
        if (!finished) abandoned += 1;
      });
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      if (reply.raw !== undefined) res.write(reply.raw);
      const newline = reply.crlf === true ? "\r\n" : "\n";
      for (const event of reply.events ?? []) {
        if (res.destroyed) return;
        if (reply.eventDelayMs !== undefined) await wait(reply.eventDelayMs);
        const text = `data: ${typeof event === "string" ? event : JSON.stringify(event)}${newline}${newline}`;
        if (reply.splitEvents === true) {
          const middle = Math.floor(text.length / 2);
          res.write(text.slice(0, middle));
          await wait(1);
          res.write(text.slice(middle));
        } else {
          res.write(text);
        }
      }
      if (reply.hang === true) return;
      finished = true;
      res.end();
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  fake.url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1`;
  fake.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return fake;
}
