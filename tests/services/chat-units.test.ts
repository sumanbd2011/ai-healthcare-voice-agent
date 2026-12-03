import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { PRODUCTION_DB_ENV } from "../helpers/production-env.js";

process.env["LOG_LEVEL"] = "error";
const { InMemoryChatMessageRepository, InMemoryChatRoomRepository } = await import("../../src/modules/chat/chat.repository.js");
const { PresenceTracker } = await import("../../src/modules/chat/chat-presence.js");
const { InMemoryRealtimeTicketStore } = await import("../../src/modules/realtime/realtime-ticket.store.js");
const { createChannelAuthorizer, denyAllChannels } = await import("../../src/modules/realtime/channel-authorization.js");
const { RealtimeConnection } = await import("../../src/modules/realtime/realtime-connection.js");
const { loadConfig } = await import("../../src/config/index.js");
const { redactSensitive, REDACTED } = await import("../../src/utils/redact.js");

const ALICE = { id: "alice", roles: ["patient" as const], method: "mock" as const };

const newMessage = (roomId: string, clientMessageId: string, senderId = "alice") => ({
  roomId,
  senderId,
  clientMessageId,
  text: "hi",
  createdAt: new Date(0).toISOString(),
});

describe("InMemoryChatMessageRepository", () => {
  it("assigns per-room sequences 1, 2, 3, ... independently for each room", async () => {
    const repo = new InMemoryChatMessageRepository();
    const results = [];
    for (const [room, id] of [["r1", "a"], ["r2", "b"], ["r1", "c"], ["r1", "d"], ["r2", "e"]] as const) {
      results.push((await repo.append(newMessage(room, id))).message.sequence);
    }
    assert.deepEqual(results, [1, 1, 2, 3, 2]);
    assert.equal(await repo.lastSequence("r1"), 3);
    assert.equal(await repo.lastSequence("unknown"), 0);
  });

  it("never hands out the same sequence twice, even for concurrent appends", async () => {
    const repo = new InMemoryChatMessageRepository();
    const results = await Promise.all(Array.from({ length: 50 }, (_unused, i) => repo.append(newMessage("r1", `c${i}`))));
    const sequences = results.map((r) => r.message.sequence).sort((a, b) => a - b);
    assert.deepEqual(sequences, Array.from({ length: 50 }, (_unused, i) => i + 1));
  });

  it("is idempotent per (room, sender, clientMessageId), including concurrent duplicates", async () => {
    const repo = new InMemoryChatMessageRepository();
    const [first, second] = await Promise.all([repo.append(newMessage("r1", "same")), repo.append(newMessage("r1", "same"))]);
    assert.equal(first?.created, true);
    assert.equal(second?.created, false);
    assert.equal(second?.message.id, first?.message.id);
    assert.equal(await repo.lastSequence("r1"), 1);

    assert.equal((await repo.append(newMessage("r1", "same", "bob"))).created, true, "another sender may reuse the value");
    assert.equal((await repo.append(newMessage("r2", "same"))).created, true, "so may another room");
  });

  it("returned entities are copies: callers can't mutate stored messages", async () => {
    const repo = new InMemoryChatMessageRepository();
    const { message } = await repo.append(newMessage("r1", "x"));
    message.text = "tampered";
    assert.equal((await repo.findAfter("r1", 0, 10))[0]?.text, "hi");
  });
});

describe("InMemoryChatRoomRepository.addMembers", () => {
  it("concurrent additions never overwrite each other", async () => {
    const repo = new InMemoryChatRoomRepository();
    const room = await repo.create({ name: "g", type: "group", memberIds: ["alice"], createdBy: "alice", createdAt: "" });
    await Promise.all([repo.addMembers(room.id, ["bob"]), repo.addMembers(room.id, ["carol"]), repo.addMembers(room.id, ["bob"])]);
    assert.deepEqual((await repo.findById(room.id))?.memberIds.sort(), ["alice", "bob", "carol"]);
  });
});

describe("InMemoryRealtimeTicketStore", () => {
  it("issues unguessable tickets that work exactly once", async () => {
    const store = new InMemoryRealtimeTicketStore();
    const { ticket } = await store.issue(ALICE, 30_000);
    assert.match(ticket, /^rt_[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(await store.consume(ticket), ALICE);
    assert.equal(await store.consume(ticket), null, "single use");
    assert.equal(store.size, 0);
  });

  it("expires at exactly the TTL and sweeps expired tickets", async () => {
    let now = 0;
    const store = new InMemoryRealtimeTicketStore({ now: () => now });
    const a = await store.issue(ALICE, 1_000);
    const b = await store.issue(ALICE, 1_000);
    assert.equal(a.expiresAt.getTime(), 1_000);
    now = 999;
    assert.deepEqual(await store.consume(a.ticket), ALICE);
    now = 1_000;
    assert.equal(await store.consume(b.ticket), null);

    await store.issue(ALICE, 1_000); // issue() sweeps expired leftovers
    now = 5_000;
    await store.issue(ALICE, 1_000);
    assert.equal(store.size, 1);
  });

  it("rejects malformed tickets and caps outstanding tickets", async () => {
    const store = new InMemoryRealtimeTicketStore({ maxTickets: 2 });
    assert.equal(await store.consume(""), null);
    assert.equal(await store.consume("rt_short"), null);
    await store.issue(ALICE, 30_000);
    await store.issue(ALICE, 30_000);
    await assert.rejects(store.issue(ALICE, 30_000), { code: "TOO_MANY_REQUESTS" });
  });
});

describe("PresenceTracker", () => {
  const connection = (id: string, userId: string) =>
    new RealtimeConnection({
      id,
      requestId: id,
      user: { id: userId, roles: ["patient"], method: "mock" },
      socket: { readyState: 1, bufferedAmount: 0, send: () => undefined, close: () => undefined, terminate: () => undefined, ping: () => undefined },
      limits: { maxBufferedBytes: 1000, rateLimit: { maxMessages: 10, windowMs: 1000 } },
    });

  it("only the first connection brings a user online and only the last takes them offline", () => {
    const presence = new PresenceTracker();
    const [phone, laptop, bob] = [connection("c1", "alice"), connection("c2", "alice"), connection("c3", "bob")];
    assert.deepEqual([presence.add(phone), presence.add(laptop), presence.add(bob), presence.add(phone)], [true, false, true, false]);
    assert.equal(presence.connectionsOf("alice").length, 2);
    assert.equal(presence.remove(phone), false);
    assert.equal(presence.isOnline("alice"), true);
    assert.equal(presence.remove(laptop), true);
    assert.equal(presence.isOnline("alice"), false);
    assert.equal(presence.remove(laptop), false, "removing twice is harmless");
    assert.equal(presence.onlineUserCount, 1);
  });
});

describe("Channel authorization", () => {
  it("development allows demo channels but never reserved prefixes; production denies all", () => {
    const dev = createChannelAuthorizer(loadConfig({ NODE_ENV: "development" }));
    const prod = createChannelAuthorizer(loadConfig({ NODE_ENV: "production", CORS_ORIGIN: "https://app.example.com", ...PRODUCTION_DB_ENV }));
    assert.equal(dev(ALICE, "calls"), true);
    assert.equal(dev(ALICE, "chat.room.123"), false);
    assert.equal(dev(ALICE, "presence.alice"), false);
    assert.equal(prod(ALICE, "calls"), false);
    assert.equal(denyAllChannels(ALICE, "calls"), false);
  });
});

describe("Log redaction", () => {
  it("redacts ticket fields but not settings that merely mention tickets", () => {
    assert.deepEqual(redactSensitive({ ticket: "rt_x", wsTicket: "rt_y", ticketTtlMs: 30_000, userId: "alice" }), {
      ticket: REDACTED,
      wsTicket: REDACTED,
      ticketTtlMs: 30_000,
      userId: "alice",
    });
  });
});
