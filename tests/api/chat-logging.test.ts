import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { request } from "../helpers/http.js";
import { asUser, startRealtimeTestServer, type RealtimeTestServer } from "../helpers/realtime-server.js";
import type { UpgradeRejection } from "../helpers/ws-client.js";

// The most verbose level: if text or tickets leaked into ANY log line, this would see it.
process.env["LOG_LEVEL"] = "debug";

/** Captures everything written to stdout/stderr (where the logger writes) while `run` executes. */
async function captureOutput(run: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const originals = { out: process.stdout.write.bind(process.stdout), err: process.stderr.write.bind(process.stderr) };
  const capture = (original: typeof originals.out) =>
    ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return (original as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write;
  process.stdout.write = capture(originals.out);
  process.stderr.write = capture(originals.err);
  try {
    await run();
  } finally {
    process.stdout.write = originals.out;
    process.stderr.write = originals.err;
  }
  return chunks.join("");
}

describe("Logs never contain message text or tickets", () => {
  let server: RealtimeTestServer;
  before(async () => {
    server = await startRealtimeTestServer({ env: { LOG_LEVEL: "debug" } });
  });
  after(() => server.close());

  it("covers the whole flow: ticket, upgrade, join, send, retry, history, reuse", async () => {
    const SECRET_TEXT = "Fictional-PHI: patient Jane Roe, HbA1c 9.1%";
    const tickets: string[] = [];

    const logs = await captureOutput(async () => {
      const roomId = await server.createRoom("alice", ["bob"]);
      const ticket = await server.issueTicket("alice");
      tickets.push(ticket);
      const alice = await server.connect({}, `${server.wsUrl}?ticket=${ticket}`);
      await alice.next("welcome");
      await server.join(alice, roomId);

      alice.send({ type: "chat.send", payload: { roomId, clientMessageId: "log-1", text: SECRET_TEXT } });
      await alice.next("chat.ack");
      await alice.next("chat.message");
      alice.send({ type: "chat.send", payload: { roomId, clientMessageId: "log-1", text: SECRET_TEXT } }); // idempotent retry
      await alice.next("chat.ack");
      alice.send({ type: "chat.send", payload: { roomId, clientMessageId: "log-2", text: `${SECRET_TEXT}${"!".repeat(2001)}` } }); // invalid
      await alice.next("error");

      const history = await request(`${server.api}/chat/rooms/${roomId}/messages`, { headers: asUser("alice") });
      assert.equal(history.body.data.items[0].text, SECRET_TEXT, "members do get the text");

      // Reusing the ticket: rejected upgrade (logged as a warning).
      const reused = await server.connect({}, `${server.wsUrl}?ticket=${ticket}`).catch((error: UpgradeRejection) => error);
      assert.equal((reused as UpgradeRejection).statusCode, 401);
      // A wrong-user attempt is logged too.
      const second = await server.issueTicket("alice");
      tickets.push(second);
      await server.connect({ headers: asUser("mallory") }, `${server.wsUrl}?ticket=${second}`).catch(() => undefined);
      await alice.dispose();
    });

    // The capture worked: the flow's events are there...
    assert.match(logs, /Realtime ticket issued/);
    assert.match(logs, /Realtime ticket consumed/);
    assert.match(logs, /Chat message stored/);
    assert.match(logs, /WebSocket upgrade rejected/);
    assert.match(logs, /different user/);
    // ...but never the text or a ticket (not even the random part on its own).
    assert.equal(logs.includes("Jane Roe"), false, "message text leaked into the logs");
    assert.equal(logs.includes("HbA1c"), false, "message text leaked into the logs");
    for (const ticket of tickets) {
      assert.equal(logs.includes(ticket.slice(3)), false, "a ticket leaked into the logs");
    }
    assert.doesNotMatch(logs, /\?ticket=/, "no URL with a ticket was logged");
  });
});
