import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";

import { request } from "../helpers/http.js";
import { asUser, startRealtimeTestServer, type RealtimeTestServer } from "../helpers/realtime-server.js";
import { waitFor, type TestWsClient, type UpgradeRejection, type WsMessage } from "../helpers/ws-client.js";

process.env["LOG_LEVEL"] = "error";
const { InMemoryRealtimeTicketStore } = await import("../../src/modules/realtime/realtime-ticket.store.js");

// Deterministic timing: no test sleeps. "Nothing else arrived" is proven with a barrier:
// the sender emits one more chat message, and because each socket delivers in order,
// anything sent to a receiver earlier must already be in its inbox when the barrier arrives.

async function rejection(promise: Promise<unknown>): Promise<UpgradeRejection> {
  try {
    await promise;
  } catch (error) {
    if (typeof error === "object" && error !== null && "statusCode" in error) return error as UpgradeRejection;
    throw error;
  }
  assert.fail("expected the upgrade to be rejected");
}

let messageCounter = 0;
function sendChat(client: TestWsClient, roomId: string, text: string, clientMessageId = `cm-${++messageCounter}`) {
  client.send({ type: "chat.send", id: `send-${clientMessageId}`, payload: { roomId, clientMessageId, text } });
  return clientMessageId;
}

/** Sends a barrier message from `sender` and waits until every receiver has it. */
async function barrier(sender: TestWsClient, roomId: string, receivers: TestWsClient[]) {
  const clientMessageId = sendChat(sender, roomId, "barrier");
  await sender.next("chat.ack");
  for (const receiver of receivers) {
    for (;;) {
      const message = await receiver.next("chat.message");
      if (message.payload.clientMessageId === clientMessageId) break;
    }
  }
}

const pendingOf = (client: TestWsClient, type: string) => client.pending.filter((m: WsMessage) => m.type === type);

describe("Realtime tickets: WebSocket upgrade", () => {
  let clock = 1_000_000;
  let server: RealtimeTestServer;
  before(async () => {
    server = await startRealtimeTestServer({
      env: { REALTIME_TICKET_TTL_MS: "5000" },
      overrides: { realtimeTicketStore: new InMemoryRealtimeTicketStore({ now: () => clock }) },
    });
  });
  after(() => server.close());

  const ticketUrl = (ticket: string) => `${server.wsUrl}?ticket=${encodeURIComponent(ticket)}`;

  it("a valid ticket authenticates the upgrade as the user it was issued to (no headers needed)", async () => {
    const ticket = await server.issueTicket("alice", "doctor");
    const client = await server.connect({}, ticketUrl(ticket));
    const welcome = await client.next("welcome");
    assert.deepEqual(welcome.payload.user, { id: "alice", roles: ["doctor"] });
  });

  it("a ticket works only once (reuse → 401)", async () => {
    const ticket = await server.issueTicket("alice");
    await (await server.connect({}, ticketUrl(ticket))).next("welcome");
    const reused = await rejection(server.connect({}, ticketUrl(ticket)));
    assert.equal(reused.statusCode, 401);
    assert.equal(reused.body.error.code, "UNAUTHORIZED");
  });

  it("an expired ticket is rejected (401); one just inside its TTL works", async () => {
    const fresh = await server.issueTicket("alice");
    const stale = await server.issueTicket("alice");
    clock += 4_999;
    await (await server.connect({}, ticketUrl(fresh))).next("welcome");
    clock += 1;
    assert.equal((await rejection(server.connect({}, ticketUrl(stale)))).statusCode, 401);
  });

  it("a ticket presented with a different user's identity is rejected and burned", async () => {
    const ticket = await server.issueTicket("alice");
    const wrongUser = await rejection(server.connect({ headers: asUser("bob") }, ticketUrl(ticket)));
    assert.equal(wrongUser.statusCode, 401);
    assert.match(wrongUser.body.message, /different user/);
    assert.equal((await rejection(server.connect({}, ticketUrl(ticket)))).statusCode, 401, "burned after the attempt");
  });

  it("garbage, unknown or duplicated tickets are 401, and no ticket + no headers is 401", async () => {
    const valid = await server.issueTicket("alice");
    for (const url of [
      ticketUrl("nope"),
      ticketUrl(`rt_${"A".repeat(43)}`),
      `${server.wsUrl}?ticket=${valid}&ticket=${valid}`,
      server.wsUrl,
    ]) {
      assert.equal((await rejection(server.connect({}, url))).statusCode, 401, url.replace(valid, "<ticket>"));
    }
  });

  it("allows a same-origin browser page (e.g. /dev/chat) but still rejects foreign origins", async () => {
    const sameOrigin = await server.connect({ origin: server.origin }, ticketUrl(await server.issueTicket("alice")));
    await sameOrigin.next("welcome");
    const foreign = await rejection(server.connect({ origin: "https://evil.example" }, ticketUrl(await server.issueTicket("alice"))));
    assert.equal(foreign.statusCode, 403);
  });
});

describe("Realtime chat: membership and channel authorization", () => {
  let server: RealtimeTestServer;
  let roomId: string;
  before(async () => {
    server = await startRealtimeTestServer();
    roomId = await server.createRoom("alice", ["bob"]);
  });
  after(() => server.close());

  it("a non-member can't join, send or type, and gets the same 403 for a missing room", async () => {
    const carol = await server.connectAs("carol");
    carol.send({ type: "chat.join", id: "j1", payload: { roomId } });
    const joinError = await carol.next("error");
    assert.equal(joinError.id, "j1");
    assert.equal(joinError.payload.code, "FORBIDDEN");

    carol.send({ type: "chat.join", id: "j2", payload: { roomId: randomUUID() } });
    const missing = await carol.next("error");
    assert.equal(missing.payload.code, "FORBIDDEN");
    assert.equal(missing.payload.message, joinError.payload.message, "no existence leak");

    sendChat(carol, roomId, "let me in");
    assert.equal((await carol.next("error")).payload.code, "FORBIDDEN");
    carol.send({ type: "chat.typing", payload: { roomId } });
    assert.equal((await carol.next("error")).payload.code, "FORBIDDEN");
  });

  it("the generic subscribe can't reach chat or presence channels (Day 5 gap closed)", async () => {
    const carol = await server.connectAs("carol");
    for (const channel of [`chat.room.${roomId}`, "presence.alice"]) {
      carol.send({ type: "subscribe", id: "s1", payload: { channel } });
      const error = await carol.next("error");
      assert.equal(error.payload.code, "FORBIDDEN", channel);
    }
    carol.send({ type: "subscribe", payload: { channel: "calls" } });
    assert.equal((await carol.next("subscribed")).payload.channel, "calls", "dev demo channels still work in development");
  });

  it("typing requires having joined the room", async () => {
    const bob = await server.connectAs("bob");
    bob.send({ type: "chat.typing", id: "t1", payload: { roomId } });
    const error = await bob.next("error");
    assert.equal(error.id, "t1");
    assert.match(error.payload.message, /Join the room/);
  });

  it("validates chat messages: text is trimmed, 1-2000 characters", async () => {
    const alice = await server.connectAs("alice");
    for (const text of ["   ", "x".repeat(2001)]) {
      sendChat(alice, roomId, text);
      assert.equal((await alice.next("error")).payload.code, "VALIDATION_ERROR");
    }
    await server.join(alice, roomId);
    sendChat(alice, roomId, "  hello  ");
    await alice.next("chat.ack");
    assert.equal((await alice.next("chat.message")).payload.text, "hello");
  });
});

describe("Realtime chat: delivery, acks and idempotency", () => {
  let server: RealtimeTestServer;
  let roomId: string;
  before(async () => {
    server = await startRealtimeTestServer();
    roomId = await server.createRoom("alice", ["bob"]);
  });
  after(() => server.close());

  it("fans out to every member connection; the sender gets an ack", async () => {
    const [alice1, alice2, bob] = await Promise.all([server.connectAs("alice"), server.connectAs("alice"), server.connectAs("bob")]);
    for (const client of [alice1, alice2, bob]) await server.join(client, roomId);

    const clientMessageId = sendChat(alice1, roomId, "Your lab results are ready");
    const ack = await alice1.next("chat.ack");
    assert.equal(ack.id, `send-${clientMessageId}`);
    assert.equal(ack.payload.clientMessageId, clientMessageId);
    assert.equal(ack.payload.duplicate, false);
    assert.equal(ack.payload.sequence, 1);

    for (const client of [alice1, alice2, bob]) {
      const message = await client.next("chat.message");
      assert.deepEqual(
        { sequence: message.payload.sequence, id: message.payload.id, senderId: message.payload.senderId, text: message.payload.text },
        { sequence: 1, id: ack.payload.messageId, senderId: "alice", text: "Your lab results are ready" },
      );
    }
    assert.equal(pendingOf(alice2, "chat.ack").length, 0, "only the sending connection gets the ack");
    await Promise.all([alice1.dispose(), alice2.dispose(), bob.dispose()]);
  });

  it("resending the same clientMessageId returns the original ack and never duplicates", async () => {
    const alice = await server.connectAs("alice");
    const bob = await server.connectAs("bob");
    await server.join(alice, roomId);
    await server.join(bob, roomId);

    const clientMessageId = sendChat(alice, roomId, "Take 1 tablet daily");
    const original = await alice.next("chat.ack");
    await bob.next("chat.message");

    sendChat(alice, roomId, "Take 1 tablet daily", clientMessageId); // e.g. retried after a timeout
    const retry = await alice.next("chat.ack");
    assert.deepEqual(
      { ...retry.payload, duplicate: undefined },
      { ...original.payload, duplicate: undefined },
      "same messageId and sequence",
    );
    assert.equal(retry.payload.duplicate, true);

    // Even from another connection of the same user (a reconnect), still the same message.
    const aliceAgain = await server.connectAs("alice");
    sendChat(aliceAgain, roomId, "Take 1 tablet daily", clientMessageId);
    assert.equal((await aliceAgain.next("chat.ack")).payload.messageId, original.payload.messageId);

    await barrier(alice, roomId, [bob]);
    assert.equal(pendingOf(bob, "chat.message").length, 0, "bob received the message exactly once");
    const history = await request(`${server.api}/chat/rooms/${roomId}/messages?limit=100`, { headers: asUser("bob") });
    assert.equal(history.body.data.items.filter((m: { clientMessageId: string }) => m.clientMessageId === clientMessageId).length, 1);
  });
});

describe("Realtime chat: resume after a disconnect", () => {
  let server: RealtimeTestServer;
  before(async () => {
    server = await startRealtimeTestServer({ routerOptions: { maxResumeMessages: 5 } });
  });
  after(() => server.close());

  it("chat.join with lastSequence replays exactly the missed messages, in order", async () => {
    const roomId = await server.createRoom("alice", ["bob"]);
    const alice = await server.connectAs("alice");
    await server.join(alice, roomId);
    let bob = await server.connectAs("bob");
    await server.join(bob, roomId);

    for (const text of ["one", "two", "three"]) {
      sendChat(alice, roomId, text);
      await alice.next("chat.ack");
    }
    let lastSeen = 0;
    for (let i = 0; i < 3; i += 1) lastSeen = (await bob.next("chat.message")).payload.sequence;
    assert.equal(lastSeen, 3);

    await bob.dispose(); // network drop
    for (const text of ["four", "five", "six"]) {
      sendChat(alice, roomId, text);
      await alice.next("chat.ack");
    }

    bob = await server.connectAs("bob");
    const joined = await server.join(bob, roomId, lastSeen);
    assert.deepEqual(joined.payload.resume, { status: "replayed", count: 3 });
    assert.equal(joined.payload.lastSequence, 6);
    const replayed = [await bob.next("chat.message"), await bob.next("chat.message"), await bob.next("chat.message")];
    assert.deepEqual(
      replayed.map((m) => [m.payload.sequence, m.payload.text, m.payload.replay]),
      [
        [4, "four", true],
        [5, "five", true],
        [6, "six", true],
      ],
    );
    await barrier(alice, roomId, [bob]);
    assert.equal(pendingOf(bob, "chat.message").length, 0, "nothing replayed twice, nothing extra");

    const upToDate = await server.join(await server.connectAs("bob"), roomId, 7);
    assert.deepEqual(upToDate.payload.resume, { status: "replayed", count: 0 });
  });

  it("too many missed messages → no replay, the client is told to use REST history", async () => {
    const roomId = await server.createRoom("alice", ["bob"]);
    const alice = await server.connectAs("alice");
    for (let i = 1; i <= 7; i += 1) {
      sendChat(alice, roomId, `m${i}`);
      await alice.next("chat.ack");
    }
    const bob = await server.connectAs("bob");
    const joined = await server.join(bob, roomId, 1);
    assert.deepEqual(joined.payload.resume, {
      status: "too_many",
      afterSequence: 1,
      historyPath: `/api/v1/chat/rooms/${roomId}/messages?afterSequence=1`,
    });
    await server.join(alice, roomId);
    await barrier(alice, roomId, [bob]);
    assert.equal(pendingOf(bob, "chat.message").length, 0, "no replayed messages were sent");
  });
});

describe("Realtime chat: typing indicators", () => {
  let clock = 0;
  let server: RealtimeTestServer;
  before(async () => {
    server = await startRealtimeTestServer({ routerOptions: { now: () => clock, typingThrottleMs: 2_000 } });
  });
  after(() => server.close());

  it("are broadcast to the other users, throttled per user per room, never echoed or stored", async () => {
    const roomId = await server.createRoom("alice", ["bob"]);
    const otherRoom = await server.createRoom("alice", ["bob"], "group", "Other");
    const [alice1, alice2, bob] = await Promise.all([server.connectAs("alice"), server.connectAs("alice"), server.connectAs("bob")]);
    for (const client of [alice1, alice2, bob]) {
      await server.join(client, roomId);
      await server.join(client, otherRoom);
    }
    const typing = (client: TestWsClient, id: string) => client.send({ type: "chat.typing", payload: { roomId: id } });

    typing(alice1, roomId); // t=0: broadcast
    assert.deepEqual((await bob.next("chat.typing")).payload, { roomId, userId: "alice" });

    clock = 1_999;
    typing(alice1, roomId); // throttled
    typing(alice2, roomId); // throttled too: the limit is per USER, not per connection
    typing(alice1, otherRoom); // a different room has its own window
    assert.deepEqual((await bob.next("chat.typing")).payload, { roomId: otherRoom, userId: "alice" });

    clock = 2_000;
    typing(alice2, roomId); // window passed: broadcast again
    assert.deepEqual((await bob.next("chat.typing")).payload, { roomId, userId: "alice" });

    await barrier(bob, roomId, [alice1, alice2]);
    assert.equal(pendingOf(bob, "chat.typing").length, 0, "the throttled indicators never arrived");
    assert.equal(pendingOf(alice1, "chat.typing").length + pendingOf(alice2, "chat.typing").length, 0, "not echoed to the typer");

    const history = await request(`${server.api}/chat/rooms/${roomId}/messages`, { headers: asUser("bob") });
    assert.deepEqual(history.body.data.items.map((m: { text: string }) => m.text), ["barrier"], "typing is never stored");
  });
});

describe("Realtime chat: presence", () => {
  let server: RealtimeTestServer;
  before(async () => {
    server = await startRealtimeTestServer();
  });
  after(() => server.close());

  it("online while ≥1 connection is open, offline after the last; only room-mates are told", async () => {
    const roomId = await server.createRoom("alice", ["bob"]);
    const bobAndCarol = await server.createRoom("bob", ["carol"]);
    const bob = await server.connectAs("bob");
    const carol = await server.connectAs("carol");
    await server.join(bob, roomId);
    await server.join(bob, bobAndCarol);
    const carolJoined = await server.join(carol, bobAndCarol);
    assert.deepEqual(carolJoined.payload.members, [
      { userId: "bob", online: true },
      { userId: "carol", online: true },
    ]);
    assert.equal((await bob.next("presence.update")).payload.userId, "carol", "bob shares a room with carol");

    const alice1 = await server.connectAs("alice");
    const joined = await server.join(alice1, roomId);
    assert.deepEqual(joined.payload.members, [
      { userId: "alice", online: true },
      { userId: "bob", online: true },
    ]);
    const online = await bob.next("presence.update");
    assert.deepEqual({ ...online.payload, at: undefined }, { userId: "alice", status: "online", at: undefined });

    // A second connection for alice changes nothing.
    const alice2 = await server.connectAs("alice");
    await server.join(alice2, roomId);
    await barrier(alice2, roomId, [bob]);
    assert.equal(pendingOf(bob, "presence.update").length, 0, "no second 'online'");

    // Closing one of two connections: still online.
    await alice1.dispose();
    await waitFor(() => server.deps.presenceTracker.connectionsOf("alice").length === 1, 2000, "server saw the close");
    await barrier(alice2, roomId, [bob]);
    assert.equal(pendingOf(bob, "presence.update").length, 0, "still online");

    // Closing the last connection: offline.
    await alice2.dispose();
    const offline = await bob.next("presence.update");
    assert.deepEqual({ ...offline.payload, at: undefined }, { userId: "alice", status: "offline", at: undefined });
    assert.equal(server.deps.presenceTracker.isOnline("alice"), false);

    // Carol shares no room with alice: she never heard about alice.
    await barrier(bob, bobAndCarol, [carol]);
    const aboutAlice = pendingOf(carol, "presence.update").filter((m) => m.payload.userId === "alice");
    assert.deepEqual(aboutAlice, []);
  });
});

describe("Realtime chat: per-user rate limit", () => {
  let clock = 0;
  let server: RealtimeTestServer;
  before(async () => {
    server = await startRealtimeTestServer({
      env: { REALTIME_RATE_LIMIT_MAX_MESSAGES: "5", REALTIME_RATE_LIMIT_WINDOW_MS: "60000" },
      routerOptions: { now: () => clock },
    });
  });
  after(() => server.close());

  it("counts chat.send across all of a user's connections; rejected sends are not stored", async () => {
    const roomId = await server.createRoom("alice", ["bob"]);
    const alice1 = await server.connectAs("alice");
    const alice2 = await server.connectAs("alice");

    // 3 + 2 sends = the user's 5 allowed, although each connection is under its own limit.
    for (let i = 0; i < 3; i += 1) {
      sendChat(alice1, roomId, `a1-${i}`);
      assert.equal((await alice1.next("chat.ack")).payload.duplicate, false);
    }
    for (let i = 0; i < 2; i += 1) {
      sendChat(alice2, roomId, `a2-${i}`);
      await alice2.next("chat.ack");
    }

    const limitedId = sendChat(alice2, roomId, "one too many");
    const error = await alice2.next("error");
    assert.equal(error.id, `send-${limitedId}`);
    assert.equal(error.payload.code, "TOO_MANY_REQUESTS");
    assert.equal(error.payload.details.clientMessageId, limitedId);
    assert.equal(error.payload.details.retryAfterMs, 60_000);

    const history = await request(`${server.api}/chat/rooms/${roomId}/messages`, { headers: asUser("alice") });
    assert.equal(history.body.data.lastSequence, 5, "the rejected message was not stored");

    // Retries of already-stored messages don't count, and after the window the rejected one goes through.
    clock = 60_000;
    sendChat(alice1, roomId, "one too many", limitedId);
    const ack = await alice1.next("chat.ack");
    assert.deepEqual([ack.payload.sequence, ack.payload.duplicate], [6, false]);
  });
});
