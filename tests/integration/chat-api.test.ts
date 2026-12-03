import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { request, startTestServer, type TestServer } from "../helpers/http.js";
import { integrationSkip, loadIntegrationConfig } from "../helpers/integration.js";

process.env["LOG_LEVEL"] = "error";
const { createApp } = await import("../../src/app.js");
const { createDependencies } = await import("../../src/dependencies.js");
const { createMigrator } = await import("../../src/infrastructure/database/migrator.js");
const { ChatService } = await import("../../src/modules/chat/chat.service.js");
const { SqlServerChatMessageRepository, SqlServerChatRoomRepository } = await import(
  "../../src/modules/chat/chat.sqlserver.repository.js"
);
type AppDependencies = import("../../src/dependencies.js").AppDependencies;

const as = (id: string) => ({ "X-Dev-User-Id": id, "X-Dev-User-Roles": "patient" });
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe("Chat REST on SQL Server (DATA_PROVIDER=sqlserver, VoiceAgentTest)", { skip: integrationSkip }, () => {
  let server: TestServer;
  let deps: AppDependencies;
  let api: string;

  before(async () => {
    const { appConfig } = loadIntegrationConfig({ RATE_LIMIT_MAX_REQUESTS: "100000" });
    deps = createDependencies(appConfig);
    assert.ok(deps.database !== null);
    assert.ok(deps.chatRoomRepository instanceof SqlServerChatRoomRepository);
    assert.ok(deps.chatMessageRepository instanceof SqlServerChatMessageRepository);
    assert.equal((await createMigrator(deps.database).migrateToLatest()).error, undefined);
    server = await startTestServer(createApp(appConfig, deps));
    api = `${server.origin}/api/v1/chat/rooms`;
  });
  beforeEach(async () => {
    await deps.database?.deleteFrom("ChatRooms").execute();
  });
  after(async () => {
    await server?.close();
    await deps?.database?.deleteFrom("ChatRooms").execute();
    await deps?.database?.destroy();
  });

  it("create a group room, add a member, read it back; non-members get 403", async () => {
    const created = await request(api, { method: "POST", headers: as("alice"), body: { name: "Care team", type: "group", memberIds: ["bob"] } });
    assert.equal(created.status, 201);
    const roomId: string = created.body.data.id;
    assert.match(roomId, GUID);
    assert.deepEqual(created.body.data.memberIds, ["alice", "bob"]);

    const added = await request(`${api}/${roomId}/members`, { method: "POST", headers: as("bob"), body: { userIds: ["carol"] } });
    assert.equal(added.status, 200);
    assert.deepEqual(added.body.data.memberIds, ["alice", "bob", "carol"]);

    assert.equal((await request(`${api}/${roomId}`, { headers: as("carol") })).status, 200);
    assert.equal((await request(`${api}/${roomId}`, { headers: as("mallory") })).status, 403);
    const list = await request(api, { headers: as("carol") });
    assert.deepEqual(list.body.data.map((room: { id: string }) => room.id), [roomId]);
  });

  it("10 parallel requests for the same direct room → exactly 1 × 201 and 9 × 409 (the filtered unique index decides)", async () => {
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        index % 2 === 0
          ? request(api, { method: "POST", headers: as("dana"), body: { name: "DM", type: "direct", memberIds: ["eli"] } })
          : request(api, { method: "POST", headers: as("eli"), body: { name: "DM", type: "direct", memberIds: ["dana"] } }),
      ),
    );
    assert.deepEqual(responses.map((res) => res.status).sort(), [201, 409, 409, 409, 409, 409, 409, 409, 409, 409]);
    const winner = responses.find((res) => res.status === 201);
    for (const res of responses.filter((r) => r.status === 409)) {
      assert.equal(res.body.error.code, "CONFLICT");
      assert.equal(res.body.error.details.roomId, winner?.body.data.id);
    }
  });

  it("messages sent through the service get gap-free sequences; REST history pages them", async () => {
    const roomId: string = (await request(api, { method: "POST", headers: as("alice"), body: { name: "Ward", type: "group", memberIds: ["bob"] } })).body.data.id;
    const service = new ChatService(deps.chatRoomRepository, deps.chatMessageRepository);
    const alice = { id: "alice", roles: ["patient" as const], method: "mock" as const };
    const sends = await Promise.all(
      Array.from({ length: 20 }, (_, index) => service.sendMessage({ roomId, clientMessageId: `m-${index}`, text: `message ${index}` }, alice)),
    );
    assert.deepEqual(sends.map((result) => result.message.sequence).sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i + 1));

    const retry = await service.sendMessage({ roomId, clientMessageId: "m-3", text: "retry" }, alice);
    assert.equal(retry.created, false);

    const page = await request(`${api}/${roomId}/messages?limit=5`, { headers: as("bob") });
    assert.equal(page.status, 200);
    assert.deepEqual(page.body.data.items.map((m: { sequence: number }) => m.sequence), [16, 17, 18, 19, 20]);
    assert.deepEqual(page.body.data.nextCursor, { beforeSequence: 16 });
    assert.equal(page.body.data.lastSequence, 20);
    const room = await request(`${api}/${roomId}`, { headers: as("alice") });
    assert.equal(room.body.data.lastSequence, 20);
  });
});
