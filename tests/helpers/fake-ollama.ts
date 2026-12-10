/**
 * A fake Ollama server for tests: real HTTP on 127.0.0.1, `POST /api/chat` answered from a script
 * (NDJSON lines, e.g. the recorded fixtures/ollama/*.json), `GET /api/tags` from a model list.
 * It records every chat request body and notices when a client goes away before the answer ends.
 */
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeOllamaReply {
  /** HTTP status (default 200). With an error status, `lines` are ignored and `{"error": "..."}` is sent. */
  status?: number;
  lines?: readonly unknown[];
  /** Pause before each line (real time, a few ms in tests). */
  lineDelayMs?: number;
  /** Send each line in two TCP writes cut in the middle (tests the line reassembly). */
  splitLines?: boolean;
  /** Send raw text instead of JSON lines (e.g. a broken line). */
  raw?: string;
  /** Send nothing more and keep the connection open (until the client gives up). */
  hang?: boolean;
}

export interface FakeOllama {
  url: string;
  /** Parsed bodies of the chat requests, in order. */
  requests: Record<string, unknown>[];
  /** Chat answers the client abandoned before the last line was written. */
  readonly abandoned: number;
  /** Replies for the next chat requests, in order (the last one repeats). Assigning starts from its first reply. */
  script: FakeOllamaReply[];
  /** What GET /api/tags lists. */
  models: string[];
  close(): Promise<void>;
}

/** The `lines` of a recorded fixture (fixtures/ollama/<name>.json). */
export function ollamaFixture(name: string): unknown[] {
  const body = JSON.parse(readFileSync(new URL(`../../fixtures/ollama/${name}.json`, import.meta.url), "utf8")) as { lines: unknown[] };
  return body.lines;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function startFakeOllama(initialScript: FakeOllamaReply[] = [], models: string[] = ["qwen3:4b-instruct"]): Promise<FakeOllama> {
  let abandoned = 0;
  let served = 0;
  let script = initialScript;
  const fake: FakeOllama = {
    url: "",
    requests: [],
    get abandoned() {
      return abandoned;
    },
    get script() {
      return script;
    },
    set script(next: FakeOllamaReply[]) {
      script = next;
      served = 0;
    },
    models,
    close: async () => undefined,
  };
  const server: Server = createServer((req, res) => {
    void (async () => {
      if (req.method === "GET" && req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: fake.models.map((name) => ({ name, model: name })) }));
        return;
      }
      if (req.method !== "POST" || req.url !== "/api/chat") {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      fake.requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      const reply = fake.script[Math.min(served, fake.script.length - 1)] ?? { lines: [] };
      served += 1;
      if (reply.status !== undefined && reply.status !== 200) {
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "scripted failure with private details" }));
        return;
      }
      let finished = false;
      res.on("close", () => {
        if (!finished) abandoned += 1;
      });
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      if (reply.raw !== undefined) res.write(reply.raw);
      for (const line of reply.lines ?? []) {
        if (res.destroyed) return;
        if (reply.lineDelayMs !== undefined) await wait(reply.lineDelayMs);
        const text = `${JSON.stringify(line)}\n`;
        if (reply.splitLines === true) {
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
  fake.url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  fake.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return fake;
}
