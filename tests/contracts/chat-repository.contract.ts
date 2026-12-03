/**
 * The chat repositories' CONTRACT, run against every implementation (in-memory in `npm test`,
 * SQL Server in `npm run test:integration`). The two repositories are tested together because
 * in SQL Server a message needs its room (foreign key) and the room holds the sequence counter.
 */
import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";

import type { ChatRoomEntity } from "../../src/modules/chat/chat.entity.js";
import type {
  ChatMessageRepository,
  ChatRoomRepository,
  NewChatMessage,
  NewChatRoom,
} from "../../src/modules/chat/chat.repository.js";
import { DuplicateKeyError } from "../../src/repositories/repository-errors.js";

export interface ChatRepositories {
  rooms: ChatRoomRepository;
  messages: ChatMessageRepository;
}

export interface ChatRepositoryContractOptions {
  /** Returns EMPTY repositories. Called before every test. */
  create: () => Promise<ChatRepositories>;
  close?: () => Promise<void>;
  skip?: false | string;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNKNOWN_ID = "6f1d3c8e-2b7a-4c1e-9f00-000000000000";

let minute = 0;
/** Rooms get strictly increasing creation times, so "newest first" is well defined. */
function newRoom(overrides: Partial<NewChatRoom> = {}): NewChatRoom {
  minute += 1;
  return {
    name: "Care team",
    type: "group",
    memberIds: ["nurse-1", "doctor-1"],
    createdBy: "nurse-1",
    createdAt: new Date(Date.UTC(2026, 11, 1, 8, minute)).toISOString(),
    ...overrides,
  };
}

let clientCounter = 0;
function newMessage(roomId: string, overrides: Partial<NewChatMessage> = {}): NewChatMessage {
  clientCounter += 1;
  return {
    roomId,
    senderId: "nurse-1",
    clientMessageId: `c-${clientCounter}`,
    text: "Room 4 needs a check",
    createdAt: "2026-12-01T09:00:00.123Z",
    ...overrides,
  };
}

const sequences = (items: ReadonlyArray<{ sequence: number }>) => items.map((message) => message.sequence);
const ids = (rooms: readonly ChatRoomEntity[]) => rooms.map((room) => room.id);

export function describeChatRepositoryContract(name: string, options: ChatRepositoryContractOptions): void {
  describe(`Chat repositories contract: ${name}`, { skip: options.skip ?? false }, () => {
    let rooms: ChatRoomRepository;
    let messages: ChatMessageRepository;

    beforeEach(async () => {
      ({ rooms, messages } = await options.create());
    });
    after(async () => {
      await options.close?.();
    });

    describe("rooms", () => {
      it("create stores every field, keeps member order and assigns a lowercase GUID id", async () => {
        const input = newRoom({ memberIds: ["nurse-1", "zeta", "alpha", "doctor-1"] });
        const room = await rooms.create(input);
        assert.match(room.id, GUID);
        assert.deepEqual({ ...room, id: undefined }, { ...input, id: undefined });
        assert.deepEqual(await rooms.findById(room.id), room);
        assert.deepEqual(await rooms.findById(room.id.toUpperCase()), room, "GUIDs compare case-insensitively");
        assert.equal(await rooms.findById(UNKNOWN_ID), undefined);
      });

      it("only ONE direct room per pair, in either order; groups with the same people are fine", async () => {
        const direct = await rooms.create(newRoom({ type: "direct", memberIds: ["ana", "ben"], createdBy: "ana" }));
        await assert.rejects(
          rooms.create(newRoom({ type: "direct", memberIds: ["ben", "ana"], createdBy: "ben" })),
          (error: unknown) => error instanceof DuplicateKeyError && error.field === "members",
        );
        await rooms.create(newRoom({ type: "group", memberIds: ["ana", "ben"], createdBy: "ana" }));
        assert.equal((await rooms.findDirectRoom("ben", "ana"))?.id, direct.id);
        assert.equal((await rooms.findDirectRoom("ana", "ben"))?.id, direct.id);
        assert.equal(await rooms.findDirectRoom("ana", "carl"), undefined);
      });

      it("user IDs are case-sensitive: 'Ana' and 'ana' are different people", async () => {
        await rooms.create(newRoom({ type: "direct", memberIds: ["ana", "ben"], createdBy: "ana" }));
        const other = await rooms.create(newRoom({ type: "direct", memberIds: ["Ana", "ben"], createdBy: "Ana" }));
        assert.deepEqual(ids(await rooms.findAllForMember("Ana")), [other.id]);
        assert.equal((await rooms.findAllForMember("ANA")).length, 0);
      });

      it("10 parallel creates of the same direct room → exactly 1 succeeds", async () => {
        const results = await Promise.allSettled(
          Array.from({ length: 10 }, (_, index) =>
            rooms.create(newRoom({ type: "direct", memberIds: index % 2 === 0 ? ["x", "y"] : ["y", "x"], createdBy: "x" })),
          ),
        );
        assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
        for (const result of results) {
          if (result.status === "rejected") assert.ok(result.reason instanceof DuplicateKeyError, String(result.reason));
        }
      });

      it("findAllForMember / findPageForMember: only the member's rooms, newest first, stable pages", async () => {
        const created: ChatRoomEntity[] = [];
        for (let index = 0; index < 5; index += 1) created.push(await rooms.create(newRoom({ memberIds: ["me", `other-${index}`], createdBy: "me" })));
        await rooms.create(newRoom({ memberIds: ["someone-else"], createdBy: "someone-else" }));
        const newestFirst = ids(created).reverse();

        assert.deepEqual(ids(await rooms.findAllForMember("me")), newestFirst);
        const first = await rooms.findPageForMember("me", { page: 1, pageSize: 2 });
        const second = await rooms.findPageForMember("me", { page: 2, pageSize: 2 });
        const third = await rooms.findPageForMember("me", { page: 3, pageSize: 2 });
        assert.equal(first.totalRecords, 5);
        assert.deepEqual([...ids(first.items), ...ids(second.items), ...ids(third.items)], newestFirst);
        assert.deepEqual(first.items[0]?.memberIds, ["me", "other-4"], "rooms come with their members");
        assert.deepEqual(await rooms.findPageForMember("nobody", { page: 1, pageSize: 2 }), { items: [], totalRecords: 0 });
      });

      it("rooms with the same creation time still page without overlap", async () => {
        const createdAt = "2026-12-02T10:00:00.000Z";
        const created: string[] = [];
        for (let index = 0; index < 5; index += 1) created.push((await rooms.create(newRoom({ createdAt, memberIds: ["tie"] }))).id);
        const seen: string[] = [];
        for (const page of [1, 2, 3]) seen.push(...ids((await rooms.findPageForMember("tie", { page, pageSize: 2 })).items));
        assert.deepEqual([...seen].sort(), [...created].sort());
      });

      it("addMembers appends new members in order, ignores existing ones; unknown room → undefined", async () => {
        const room = await rooms.create(newRoom({ memberIds: ["a", "b"], createdBy: "a" }));
        const updated = await rooms.addMembers(room.id, ["c", "a", "d", "c"]);
        assert.deepEqual(updated?.memberIds, ["a", "b", "c", "d"]);
        assert.deepEqual((await rooms.findById(room.id))?.memberIds, ["a", "b", "c", "d"]);
        assert.deepEqual((await rooms.findAllForMember("d")).map((r) => r.id), [room.id]);
        assert.equal(await rooms.addMembers(UNKNOWN_ID, ["x"]), undefined);
      });

      it("parallel addMembers never lose a member or add one twice", async () => {
        const room = await rooms.create(newRoom({ memberIds: ["owner"], createdBy: "owner" }));
        await Promise.all(Array.from({ length: 10 }, (_, index) => rooms.addMembers(room.id, [`u${index}`, "shared"])));
        const members = (await rooms.findById(room.id))?.memberIds ?? [];
        assert.equal(members.length, 12);
        assert.equal(new Set(members).size, 12);
        assert.equal(members[0], "owner");
      });
    });

    describe("messages", () => {
      let room: ChatRoomEntity;
      beforeEach(async () => {
        room = await rooms.create(newRoom());
      });

      it("append assigns 1, 2, 3 per room and stores every field", async () => {
        const other = await rooms.create(newRoom());
        const input = newMessage(room.id, { text: "Zimmer 4 🩺 «ok» — 다음" });
        const first = await messages.append(input);
        assert.equal(first.created, true);
        assert.match(first.message.id, GUID);
        assert.deepEqual({ ...first.message, id: undefined }, { ...input, id: undefined, sequence: 1 });
        assert.equal((await messages.append(newMessage(room.id))).message.sequence, 2);
        assert.equal((await messages.append(newMessage(other.id))).message.sequence, 1, "each room counts on its own");
        assert.equal((await messages.append(newMessage(room.id))).message.sequence, 3);
        assert.equal(await messages.lastSequence(room.id), 3);
        assert.equal(await messages.lastSequence(other.id), 1);
        assert.equal(await messages.lastSequence(UNKNOWN_ID), 0);
      });

      it("keeps a 2000-character text exactly", async () => {
        const text = "é".repeat(2000);
        const { message } = await messages.append(newMessage(room.id, { text }));
        assert.equal((await messages.findAfter(room.id, 0, 10))[0]?.text, text);
        assert.equal(message.text, text);
      });

      it("a retried clientMessageId returns the ORIGINAL message and leaves no gap", async () => {
        const input = newMessage(room.id, { clientMessageId: "retry-1" });
        const original = await messages.append(input);
        const retry = await messages.append({ ...input, text: "a different text", createdAt: "2026-12-01T09:05:00.000Z" });
        assert.equal(retry.created, false);
        assert.deepEqual(retry.message, original.message);
        assert.equal(await messages.lastSequence(room.id), 1);
        assert.equal((await messages.append(newMessage(room.id))).message.sequence, 2, "no number was skipped");
        assert.deepEqual(await messages.findByClientMessageId(room.id, "nurse-1", "retry-1"), original.message);
        assert.equal(await messages.findByClientMessageId(room.id, "nurse-1", "RETRY-1"), undefined, "client IDs are case-sensitive");
      });

      it("the same clientMessageId from another sender or in another room is a NEW message", async () => {
        const other = await rooms.create(newRoom());
        const a = await messages.append(newMessage(room.id, { clientMessageId: "same", senderId: "nurse-1" }));
        const b = await messages.append(newMessage(room.id, { clientMessageId: "same", senderId: "doctor-1" }));
        const c = await messages.append(newMessage(other.id, { clientMessageId: "same", senderId: "nurse-1" }));
        assert.deepEqual([a.created, b.created, c.created], [true, true, true]);
        assert.deepEqual([a.message.sequence, b.message.sequence, c.message.sequence], [1, 2, 1]);
      });

      it("50 parallel appends to one room → sequences exactly 1..50", async () => {
        const results = await Promise.all(Array.from({ length: 50 }, () => messages.append(newMessage(room.id))));
        assert.ok(results.every((result) => result.created));
        assert.deepEqual(
          sequences(results.map((result) => result.message)).sort((a, b) => a - b),
          Array.from({ length: 50 }, (_, index) => index + 1),
        );
        assert.equal(await messages.lastSequence(room.id), 50);
        assert.deepEqual(sequences(await messages.findAfter(room.id, 0, 100)), Array.from({ length: 50 }, (_, index) => index + 1));
      });

      it("10 parallel retries of one clientMessageId → 1 message, all get it, and no gap afterwards", async () => {
        const input = newMessage(room.id, { clientMessageId: "storm" });
        const results = await Promise.all(Array.from({ length: 10 }, () => messages.append(input)));
        assert.equal(results.filter((result) => result.created).length, 1);
        const ids = new Set(results.map((result) => result.message.id));
        assert.equal(ids.size, 1);
        assert.equal(await messages.lastSequence(room.id), 1);
        assert.equal((await messages.append(newMessage(room.id))).message.sequence, 2);
      });

      it("findAfter / findBefore page through history, always oldest first", async () => {
        for (let index = 0; index < 7; index += 1) await messages.append(newMessage(room.id));
        assert.deepEqual(sequences(await messages.findAfter(room.id, 0, 3)), [1, 2, 3]);
        assert.deepEqual(sequences(await messages.findAfter(room.id, 5, 10)), [6, 7]);
        assert.deepEqual(sequences(await messages.findAfter(room.id, 7, 10)), []);
        assert.deepEqual(sequences(await messages.findBefore(room.id, undefined, 3)), [5, 6, 7]);
        assert.deepEqual(sequences(await messages.findBefore(room.id, 5, 3)), [2, 3, 4]);
        assert.deepEqual(sequences(await messages.findBefore(room.id, 3, 10)), [1, 2]);
        assert.deepEqual(sequences(await messages.findBefore(room.id.toUpperCase(), 3, 10)), [1, 2]);
        assert.deepEqual(await messages.findAfter(UNKNOWN_ID, 0, 10), []);
      });
    });
  });
}
