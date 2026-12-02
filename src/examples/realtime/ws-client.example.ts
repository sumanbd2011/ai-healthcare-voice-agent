/**
 * Day 5 example: a WebSocket client that behaves like a (much simplified) Twilio
 * Media Stream: it streams 50 audio frames of 20 ms each, in real time.
 *
 *   npm run dev                                                   (terminal 1)
 *   npm run examples:ws                                           (terminal 2)
 *   npm run examples:ws -- ws://localhost:3101/ws/v1/realtime     (another server)
 *
 * Uses the development-only mock auth headers, so it only works against a
 * development server. Learning code: the API server never imports it.
 */

import { WebSocket } from "ws";

import type { ServerMessage } from "../../modules/realtime/realtime.schemas.js";

const url = process.argv[2] ?? process.env["REALTIME_URL"] ?? "ws://localhost:3000/ws/v1/realtime";
const FRAME_COUNT = 50;
const FRAME_MS = 20;
// 20 ms of 8 kHz μ-law = 160 bytes. 0xFF is μ-law silence, i.e. a quiet caller.
const SILENT_FRAME = Buffer.alloc(160, 0xff).toString("base64");

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));
const elapsed = (start: number) => `${(performance.now() - start).toFixed(0).padStart(5)} ms`;

function waitForMessage(socket: WebSocket, type: ServerMessage["type"], timeoutMs = 3000): Promise<ServerMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off("message", onMessage);
      reject(new Error(`Timed out waiting for "${type}"`));
    }, timeoutMs);
    function onMessage(data: Buffer): void {
      const message = JSON.parse(data.toString("utf8")) as ServerMessage;
      if (message.type === type) {
        clearTimeout(timer);
        socket.off("message", onMessage);
        resolve(message);
      }
    }
    socket.on("message", onMessage);
  });
}

async function main(): Promise<void> {
  console.log(`Connecting to ${url}`);
  const socket = new WebSocket(url, {
    headers: { "X-Dev-User-Id": "example-client", "X-Dev-User-Roles": "patient" },
  });

  // Register before "open": the welcome message can arrive in the same network read.
  const welcome = waitForMessage(socket, "welcome");
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("unexpected-response", (_req, res) => reject(new Error(`Upgrade rejected with HTTP ${res.statusCode}`)));
    socket.once("error", reject);
  });
  const start = performance.now();

  const hello = await welcome;
  if (hello.type === "welcome") {
    const { connectionId, protocolVersion, heartbeatIntervalMs, limits } = hello.payload;
    console.log(`${elapsed(start)}  welcome  connection=${connectionId} protocol=v${protocolVersion}`);
    console.log(`           limits: ${limits.maxMessages} msgs/${limits.windowMs} ms, ${limits.maxMessageBytes} bytes/msg, heartbeat ${heartbeatIntervalMs} ms`);
  }

  // Round-trip time: how long one message takes to reach the server and come back.
  const pong = waitForMessage(socket, "pong");
  const pingSentAt = performance.now();
  socket.send(JSON.stringify({ type: "ping", id: "ping-1", payload: { clientTime: Date.now() } }));
  await pong;
  console.log(`${elapsed(start)}  pong     round trip ${(performance.now() - pingSentAt).toFixed(1)} ms`);

  // Print acks as they arrive while frames are streaming.
  const acks: ServerMessage[] = [];
  socket.on("message", (data: Buffer) => {
    const message = JSON.parse(data.toString("utf8")) as ServerMessage;
    if (message.type === "audio.ack") {
      acks.push(message);
      const s = message.payload;
      console.log(
        `${elapsed(start)}  ack      frames=${String(s.framesReceived).padStart(2)} last=${s.lastSequence} ` +
          `fps=${s.framesPerSecond} jitter=${s.jitterMs} ms gaps=${s.gaps} duplicates=${s.duplicates}`,
      );
    } else if (message.type === "error") {
      console.log(`${elapsed(start)}  error    ${message.payload.code}: ${message.payload.message}`);
    }
  });

  console.log(`${elapsed(start)}  streaming ${FRAME_COUNT} frames x ${FRAME_MS} ms (real-time pace)...`);
  const streamStart = performance.now();
  for (let sequence = 0; sequence < FRAME_COUNT; sequence += 1) {
    // Schedule against the stream start, not the previous frame, so timer delays don't accumulate.
    await sleep(streamStart + sequence * FRAME_MS - performance.now());
    socket.send(JSON.stringify({ type: "audio.simulated", payload: { sequence, chunk: SILENT_FRAME } }));
  }
  const streamMs = performance.now() - streamStart;

  // The server acks every 10 frames, so frame 50 produces the last ack.
  const deadline = performance.now() + 2000;
  while (acks.length < FRAME_COUNT / 10 && performance.now() < deadline) await sleep(10);

  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() })),
  );
  socket.close(1000, "stream finished");
  const { code } = await closed;

  const last = acks.at(-1);
  console.log("");
  console.log(`Sent ${FRAME_COUNT} frames in ${streamMs.toFixed(0)} ms (ideal ${(FRAME_COUNT - 1) * FRAME_MS} ms)`);
  console.log(`Acks received: ${acks.length}`);
  if (last?.type === "audio.ack") {
    const s = last.payload;
    console.log(`Server saw: ${s.framesReceived} frames, ${s.bytesReceived} bytes, ${s.framesPerSecond} fps, jitter ${s.jitterMs} ms, missing ${s.missingFrames}, duplicates ${s.duplicates}`);
  }
  console.log(`Closed with code ${code} (1000 = normal closure)`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`WebSocket example failed: ${message}`);
  if (message.includes("ECONNREFUSED")) console.error("Is the server running? Start it with: npm run dev");
  process.exitCode = 1;
});
