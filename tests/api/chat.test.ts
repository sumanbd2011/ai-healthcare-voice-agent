import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";

import { request } from "../helpers/http.js";
import { PRODUCTION_DB_ENV } from "../helpers/production-env.js";
import { asUser, startRealtimeTestServer, type RealtimeTestServer } from "../helpers/realtime-server.js";

process.env["LOG_LEVEL"] = "error";
const { ChatService } = await import("../../src/modules/chat/chat.service.js");
const { loadConfig } = await import("../../src/config/index.js");
const { ConfigValidationError } = await import("../../src/config/env-reader.js");

const ALICE = asUser("alice");
const BOB = asUser("bob");
const CAROL = asUser("carol");
const ADMIN = asUser("admin-1", "admin");

describe("Chat REST: rooms", () => {
  let server: RealtimeTestServer;
  before(async () => {
    server = await startRealtimeTestServer();
  });
  after(() => server.close());

  const createRoom = (headers: Record<string, string>, body: unknown) =>
    request(`${server.api}/chat/rooms`, { method: "POST", headers, body });

  it("creates a group room; the creator becomes a member; 201 + Location", async () => {
    const res = await createRoom(ALICE, { name: "  Care team  ", type: "group", memberIds: ["bob", "alice", "bob"] });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get("location"), `/api/v1/chat/rooms/${res.body.data.id}`);
    assert.deepEqual(
      { ...res.body.data, id: undefined, createdAt: undefined },
      { id: undefined, name: "Care team", type: "group", memberIds: ["alice", "bob"], createdBy: "alice", createdAt: undefined, lastSequence: 0 },
    );
  });

  it("direct rooms need exactly one other member and are unique per pair", async () => {
    const first = await createRoom(CAROL, { name: "Carol & Dave", type: "direct", memberIds: ["dave"] });
    assert.equal(first.status, 201);
    assert.deepEqual(first.body.data.memberIds, ["carol", "dave"]);

    const again = await createRoom(asUser("dave"), { name: "Dave & Carol", type: "direct", memberIds: ["carol"] });
    assert.equal(again.status, 409);
    assert.equal(again.body.error.details.roomId, first.body.data.id);

    assert.equal((await createRoom(CAROL, { name: "Me", type: "direct", memberIds: ["carol"] })).status, 400);
    assert.equal((await createRoom(CAROL, { name: "Two", type: "direct", memberIds: ["x", "y"] })).status, 422);
  });

  it("validates the body (422) and requires authentication (401)", async () => {
    for (const body of [
      { name: "", type: "group" },
      { name: "x", type: "channel" },
      { name: "x", type: "group", memberIds: ["bad id!"] },
      { name: "x", type: "group", extra: true },
    ]) {
      const res = await createRoom(ALICE, body);
      assert.equal(res.status, 422, JSON.stringify(body));
      assert.equal(res.body.error.code, "VALIDATION_ERROR");
    }
    assert.equal((await createRoom({}, { name: "x", type: "group" })).status, 401);
  });

  it("lists only the caller's rooms, paginated", async () => {
    const owner = asUser("lister");
    for (const name of ["A", "B", "C"]) assert.equal((await createRoom(owner, { name, type: "group" })).status, 201);
    await createRoom(asUser("someone-else"), { name: "Private", type: "group" });

    const page1 = await request(`${server.api}/chat/rooms?pageSize=2`, { headers: owner });
    assert.equal(page1.status, 200);
    assert.equal(page1.body.data.length, 2);
    assert.equal(page1.body.pagination.totalRecords, 3);
    assert.equal(page1.body.pagination.hasNextPage, true);
    const page2 = await request(`${server.api}/chat/rooms?pageSize=2&page=2`, { headers: owner });
    const names = [...page1.body.data, ...page2.body.data].map((room: { name: string }) => room.name);
    assert.deepEqual(names.sort(), ["A", "B", "C"]);
  });

  it("non-members get the same 403 for existing and non-existing rooms (no existence leak)", async () => {
    const roomId = await server.createRoom("alice", ["bob"]);
    const existing = await request(`${server.api}/chat/rooms/${roomId}`, { headers: CAROL });
    const missing = await request(`${server.api}/chat/rooms/${randomUUID()}`, { headers: CAROL });
    assert.equal(existing.status, 403);
    assert.equal(missing.status, 403);
    assert.equal(existing.body.message, missing.body.message);

    for (const path of [`/chat/rooms/${roomId}/messages`, `/chat/rooms/${randomUUID()}/messages`]) {
      assert.equal((await request(`${server.api}${path}`, { headers: CAROL })).status, 403, path);
    }
    assert.equal((await request(`${server.api}/chat/rooms/${roomId}`, { headers: BOB })).status, 200);
  });

  it("members (and admins) can add members to group rooms; others get 403", async () => {
    const roomId = await server.createRoom("alice", ["bob"]);
    const add = (headers: Record<string, string>, id: string, userIds: string[]) =>
      request(`${server.api}/chat/rooms/${id}/members`, { method: "POST", headers, body: { userIds } });

    const byMember = await add(BOB, roomId, ["carol", "bob"]);
    assert.equal(byMember.status, 200);
    assert.deepEqual(byMember.body.data.memberIds, ["alice", "bob", "carol"]);

    assert.equal((await add(asUser("mallory"), roomId, ["mallory"])).status, 403, "non-member can't add (or self-add)");
    assert.equal((await add(asUser("mallory"), randomUUID(), ["mallory"])).status, 403, "same 403 for a missing room");

    assert.equal((await add(ADMIN, roomId, ["dave"])).status, 200, "admin may manage any room");
    assert.equal((await add(ADMIN, randomUUID(), ["dave"])).status, 404, "admins may learn a room doesn't exist");

    const direct = await server.createRoom("erin", ["frank"], "direct");
    assert.equal((await add(asUser("erin"), direct, ["gina"])).status, 400, "direct rooms are fixed");
    assert.equal((await add(BOB, roomId, [])).status, 422);
  });
});

describe("Chat REST: cursor-based history", () => {
  let server: RealtimeTestServer;
  let roomId: string;
  before(async () => {
    server = await startRealtimeTestServer();
    roomId = await server.createRoom("alice", ["bob"]);
    // 25 messages, seeded through the service (the same path the WebSocket uses).
    const service = new ChatService(server.deps.chatRoomRepository, server.deps.chatMessageRepository);
    for (let i = 1; i <= 25; i += 1) {
      await service.sendMessage({ roomId, clientMessageId: `c-${i}`, text: `message ${i}` }, { id: i % 2 ? "alice" : "bob", roles: ["patient"], method: "mock" });
    }
  });
  after(() => server.close());

  const history = (query: string, headers = ALICE) => request(`${server.api}/chat/rooms/${roomId}/messages${query}`, { headers });
  const sequences = (body: { data: { items: { sequence: number }[] } }) => body.data.items.map((m) => m.sequence);
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_unused, i) => from + i);

  it("pages backwards from the newest message (oldest first within a page)", async () => {
    const first = await history("?limit=10");
    assert.equal(first.status, 200);
    assert.deepEqual(sequences(first.body), range(16, 25));
    assert.equal(first.body.data.hasMore, true);
    assert.deepEqual(first.body.data.nextCursor, { beforeSequence: 16 });
    assert.equal(first.body.data.lastSequence, 25);

    const second = await history("?limit=10&beforeSequence=16");
    assert.deepEqual(sequences(second.body), range(6, 15));
    assert.deepEqual(second.body.data.nextCursor, { beforeSequence: 6 });

    const last = await history("?limit=10&beforeSequence=6");
    assert.deepEqual(sequences(last.body), range(1, 5));
    assert.equal(last.body.data.hasMore, false);
    assert.equal(last.body.data.nextCursor, null);
  });

  it("pages forwards with afterSequence until there is nothing newer", async () => {
    const pages: number[][] = [];
    let cursor = 0;
    for (;;) {
      const res = await history(`?limit=10&afterSequence=${cursor}`);
      pages.push(sequences(res.body));
      if (!res.body.data.hasMore) {
        assert.equal(res.body.data.nextCursor, null);
        break;
      }
      cursor = res.body.data.nextCursor.afterSequence;
    }
    assert.deepEqual(pages, [range(1, 10), range(11, 20), range(21, 25)]);
    assert.deepEqual(sequences((await history("?afterSequence=25")).body), []);
  });

  it("returns full message DTOs to members and validates the cursor", async () => {
    const res = await history("?afterSequence=0&limit=1", BOB);
    assert.deepEqual(Object.keys(res.body.data.items[0]).sort(), ["clientMessageId", "createdAt", "id", "roomId", "senderId", "sequence", "text"]);
    assert.equal(res.body.data.items[0].text, "message 1");

    assert.equal((await history("?afterSequence=1&beforeSequence=5")).status, 422);
    assert.equal((await history("?limit=101")).status, 422);
    assert.equal((await history("?afterSequence=-1")).status, 422);
    assert.equal((await history("", CAROL)).status, 403);
  });
});

describe("Realtime tickets over HTTP", () => {
  let server: RealtimeTestServer;
  before(async () => {
    server = await startRealtimeTestServer();
  });
  after(() => server.close());

  it("issues a random, short-lived ticket that is never cached", async () => {
    const res = await request(`${server.api}/realtime/tickets`, { method: "POST", headers: ALICE });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.match(res.body.data.ticket, /^rt_[A-Za-z0-9_-]{43}$/);
    assert.equal(res.body.data.expiresInMs, 30_000, "default TTL");
    assert.equal(res.body.data.websocketPath, `/ws/v1/realtime?ticket=${res.body.data.ticket}`);
    const other = await request(`${server.api}/realtime/tickets`, { method: "POST", headers: ALICE });
    assert.notEqual(other.body.data.ticket, res.body.data.ticket);
  });

  it("requires authentication and only allows POST", async () => {
    assert.equal((await request(`${server.api}/realtime/tickets`, { method: "POST" })).status, 401);
    assert.equal((await request(`${server.api}/realtime/tickets`, { headers: ALICE })).status, 405);
  });
});

describe("Dev chat client (development)", () => {
  let server: RealtimeTestServer;
  before(async () => {
    server = await startRealtimeTestServer();
  });
  after(() => server.close());

  it("serves the page and its static script without any inline script", async () => {
    const page = await request(`${server.origin}/dev/chat/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type") ?? "", /text\/html/);
    assert.match(page.text, /<script type="module" src="\/dev\/chat\/chat\.js"><\/script>/);
    assert.doesNotMatch(page.text.replace(/<script[^>]*src=[^>]*><\/script>/g, ""), /<script/i, "no inline scripts");
    assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'self'/, "default Helmet CSP unchanged");

    const script = await request(`${server.origin}/dev/chat/chat.js`);
    assert.equal(script.status, 200);
    assert.match(script.headers.get("content-type") ?? "", /javascript/);
    assert.doesNotMatch(script.text, /\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write/, "renders text with textContent only");
  });
});

describe("Production restrictions", () => {
  let server: RealtimeTestServer;
  before(async () => {
    server = await startRealtimeTestServer({ env: { NODE_ENV: "production", CORS_ORIGIN: "https://app.example.com", ...PRODUCTION_DB_ENV } });
  });
  after(() => server.close());

  it("has no /dev/chat route", async () => {
    for (const path of ["/dev/chat", "/dev/chat/", "/dev/chat/chat.js", "/dev/chat/index.html"]) {
      const res = await request(`${server.origin}${path}`);
      assert.equal(res.status, 404, path);
      assert.doesNotMatch(res.text, /Dev chat/);
    }
  });

  it("rejects AUTH_MODE=mock at startup", () => {
    assert.throws(
      () => loadConfig({ NODE_ENV: "production", AUTH_MODE: "mock", CORS_ORIGIN: "https://app.example.com" }),
      (error: unknown) => error instanceof ConfigValidationError && /AUTH_MODE/.test(error.message),
    );
  });

  it("ignores mock headers: chat, tickets and WebSocket upgrades are 401", async () => {
    assert.equal((await request(`${server.api}/chat/rooms`, { headers: ALICE })).status, 401);
    assert.equal((await request(`${server.api}/realtime/tickets`, { method: "POST", headers: ALICE })).status, 401);
    await assert.rejects(server.connect({ headers: ALICE }), (error: { statusCode?: number }) => error.statusCode === 401);
  });
});
