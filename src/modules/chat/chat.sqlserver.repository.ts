import { sql, type Kysely, type Selectable, type Transaction } from "kysely";

import { getUniqueViolation, runQuery } from "../../infrastructure/database/database-errors.js";
import type { ChatMessagesTable, ChatRoomsTable, Database } from "../../infrastructure/database/database.types.js";
import { isGuid, topLimit } from "../../infrastructure/database/query-helpers.js";
import { pageOffset, type PageRequest, type PageResult } from "../../utils/pagination.js";
import { ROOM_TYPES, type RoomType } from "./chat.constants.js";
import type { ChatMessageEntity, ChatRoomEntity } from "./chat.entity.js";
import {
  directRoomKey,
  type AppendResult,
  type ChatMessageRepository,
  type ChatRoomRepository,
  type NewChatMessage,
  type NewChatRoom,
} from "./chat.repository.js";

type Executor = Kysely<Database> | Transaction<Database>;

const ROOM_UNIQUE_FIELDS = { UX_ChatRooms_DirectKey: "members" } as const;
const IDEMPOTENCY_CONSTRAINT = "UQ_ChatMessages_ClientMessageId";

function isRoomType(value: string): value is RoomType {
  return (ROOM_TYPES as readonly string[]).includes(value);
}

function toRoom(row: Selectable<ChatRoomsTable>, memberIds: string[]): ChatRoomEntity {
  if (!isRoomType(row.Type)) throw new Error("dbo.ChatRooms contains an unknown room type");
  return {
    id: row.Id.toLowerCase(),
    name: row.Name,
    type: row.Type,
    memberIds,
    createdBy: row.CreatedBy,
    createdAt: row.CreatedAt.toISOString(),
  };
}

function toMessage(row: Selectable<ChatMessagesTable>): ChatMessageEntity {
  return {
    id: row.Id.toLowerCase(),
    roomId: row.RoomId.toLowerCase(),
    senderId: row.SenderId,
    clientMessageId: row.ClientMessageId,
    sequence: row.Sequence,
    text: row.Text,
    createdAt: row.CreatedAt.toISOString(),
  };
}

/** Member IDs per room (lowercase room id → IDs in join order), in one query for many rooms. */
async function membersOf(db: Executor, roomIds: readonly string[]): Promise<Map<string, string[]>> {
  const members = new Map<string, string[]>();
  if (roomIds.length === 0) return members;
  const rows = await db
    .selectFrom("ChatRoomMembers")
    .select(["RoomId", "UserId"])
    .where("RoomId", "in", roomIds)
    .orderBy("RoomId")
    .orderBy("Ordinal")
    .orderBy("UserId")
    .execute();
  for (const { RoomId, UserId } of rows) {
    const key = RoomId.toLowerCase();
    members.set(key, [...(members.get(key) ?? []), UserId]);
  }
  return members;
}

async function hydrate(db: Executor, rows: readonly Selectable<ChatRoomsTable>[]): Promise<ChatRoomEntity[]> {
  const members = await membersOf(db, rows.map((row) => row.Id));
  return rows.map((row) => toRoom(row, members.get(row.Id.toLowerCase()) ?? []));
}

/**
 * Chat rooms in dbo.ChatRooms + dbo.ChatRoomMembers. A room and its members are written in
 * one transaction. "One direct room per pair" is the filtered unique index UX_ChatRooms_DirectKey.
 */
export class SqlServerChatRoomRepository implements ChatRoomRepository {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  async findById(id: string): Promise<ChatRoomEntity | undefined> {
    if (!isGuid(id)) return undefined;
    return runQuery(async () => {
      const row = await this.db.selectFrom("ChatRooms").selectAll().where("Id", "=", id).executeTakeFirst();
      return row === undefined ? undefined : (await hydrate(this.db, [row]))[0];
    });
  }

  async create(input: NewChatRoom): Promise<ChatRoomEntity> {
    const memberIds = [...new Set(input.memberIds)];
    return runQuery(
      () =>
        this.db.transaction().execute(async (trx) => {
          const row = await trx
            .insertInto("ChatRooms")
            .values({
              Name: input.name,
              Type: input.type,
              CreatedBy: input.createdBy,
              CreatedAt: new Date(input.createdAt),
              DirectKey: input.type === "direct" ? directRoomKey(memberIds) : null,
            })
            .outputAll("inserted")
            .executeTakeFirstOrThrow();
          if (memberIds.length > 0) {
            await trx
              .insertInto("ChatRoomMembers")
              .values(memberIds.map((userId, ordinal) => ({ RoomId: row.Id, UserId: userId, Ordinal: ordinal })))
              .execute();
          }
          return toRoom(row, memberIds);
        }),
      ROOM_UNIQUE_FIELDS,
    );
  }

  async findPageForMember(userId: string, page: PageRequest): Promise<PageResult<ChatRoomEntity>> {
    const rooms = this.db
      .selectFrom("ChatRooms as r")
      .innerJoin("ChatRoomMembers as m", "m.RoomId", "r.Id")
      .where("m.UserId", "=", userId);
    return runQuery(async () => {
      const [count, rows] = await Promise.all([
        rooms.select((eb) => eb.fn.countAll<number>().as("total")).executeTakeFirstOrThrow(),
        rooms
          .selectAll("r")
          .orderBy("r.CreatedAt", "desc")
          .orderBy("r.Id", "asc") // tie-break: pages never overlap or skip rooms
          .offset(pageOffset(page))
          .fetch(page.pageSize)
          .execute(),
      ]);
      return { items: await hydrate(this.db, rows), totalRecords: Number(count.total) };
    });
  }

  async findAllForMember(userId: string): Promise<ChatRoomEntity[]> {
    return runQuery(async () => {
      const rows = await this.db
        .selectFrom("ChatRooms as r")
        .innerJoin("ChatRoomMembers as m", "m.RoomId", "r.Id")
        .selectAll("r")
        .where("m.UserId", "=", userId)
        .orderBy("r.CreatedAt", "desc")
        .orderBy("r.Id", "asc")
        .execute();
      return hydrate(this.db, rows);
    });
  }

  async findDirectRoom(userA: string, userB: string): Promise<ChatRoomEntity | undefined> {
    return runQuery(async () => {
      const row = await this.db
        .selectFrom("ChatRooms")
        .selectAll()
        .where("DirectKey", "=", directRoomKey([userA, userB]))
        .executeTakeFirst();
      return row === undefined ? undefined : (await hydrate(this.db, [row]))[0];
    });
  }

  async addMembers(roomId: string, userIds: readonly string[]): Promise<ChatRoomEntity | undefined> {
    if (!isGuid(roomId)) return undefined;
    return runQuery(() =>
      this.db.transaction().execute(async (trx) => {
        // Lock the room row until COMMIT, so two concurrent adds can't pick the same Ordinal or
        // insert the same member twice. (Table hints have no Kysely builder; the value is still a parameter.)
        const locked = await sql<Selectable<ChatRoomsTable>>`
          SELECT * FROM dbo.ChatRooms WITH (UPDLOCK, HOLDLOCK) WHERE Id = ${roomId}
        `.execute(trx);
        const row = locked.rows[0];
        if (row === undefined) return undefined;

        const current = (await membersOf(trx, [row.Id])).get(row.Id.toLowerCase()) ?? [];
        const added = [...new Set(userIds)].filter((userId) => !current.includes(userId));
        if (added.length > 0) {
          const { maxOrdinal } = await trx
            .selectFrom("ChatRoomMembers")
            .select((eb) => eb.fn.max<number | null>("Ordinal").as("maxOrdinal"))
            .where("RoomId", "=", row.Id)
            .executeTakeFirstOrThrow();
          const start = (maxOrdinal ?? -1) + 1;
          await trx
            .insertInto("ChatRoomMembers")
            .values(added.map((userId, index) => ({ RoomId: row.Id, UserId: userId, Ordinal: start + index })))
            .execute();
        }
        return toRoom(row, [...current, ...added]);
      }),
    );
  }
}

/**
 * Chat messages in dbo.ChatMessages.
 *
 * Gap-free per-room sequences: ONE transaction
 *   1. UPDATE ChatRooms SET LastSequence += 1 OUTPUT inserted.LastSequence   (row lock until COMMIT)
 *   2. INSERT ChatMessages (..., Sequence = that number)
 * Concurrent appends to one room queue on the row lock; if the INSERT fails, the ROLLBACK also
 * undoes the increment, so no number is ever skipped or reused.
 * Idempotency: UNIQUE (RoomId, SenderId, ClientMessageId); a retry returns the original message.
 */
export class SqlServerChatMessageRepository implements ChatMessageRepository {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  async append(input: NewChatMessage): Promise<AppendResult> {
    // The common retry path: found without opening a transaction.
    const existing = await this.findByClientMessageId(input.roomId, input.senderId, input.clientMessageId);
    if (existing !== undefined) return { message: existing, created: false };

    try {
      const row = await this.db.transaction().execute(async (trx) => {
        const counter = await trx
          .updateTable("ChatRooms")
          .set((eb) => ({ LastSequence: eb("LastSequence", "+", 1) }))
          .output("inserted.LastSequence")
          .where("Id", "=", input.roomId)
          .executeTakeFirst();
        if (counter === undefined) throw new Error("Cannot append a message to a chat room that does not exist");

        return trx
          .insertInto("ChatMessages")
          .values({
            RoomId: input.roomId,
            Sequence: counter.LastSequence,
            SenderId: input.senderId,
            ClientMessageId: input.clientMessageId,
            Text: input.text,
            CreatedAt: new Date(input.createdAt),
          })
          .outputAll("inserted")
          .executeTakeFirstOrThrow();
      });
      return { message: toMessage(row), created: true };
    } catch (error) {
      // A concurrent retry with the same key won the race (and our increment was rolled back).
      if (getUniqueViolation(error) === IDEMPOTENCY_CONSTRAINT) {
        const original = await this.findByClientMessageId(input.roomId, input.senderId, input.clientMessageId);
        if (original !== undefined) return { message: original, created: false };
      }
      return runQuery(() => Promise.reject(error));
    }
  }

  async findByClientMessageId(roomId: string, senderId: string, clientMessageId: string): Promise<ChatMessageEntity | undefined> {
    if (!isGuid(roomId)) return undefined;
    const row = await runQuery(() =>
      this.db
        .selectFrom("ChatMessages")
        .selectAll()
        .where("RoomId", "=", roomId)
        .where("SenderId", "=", senderId)
        .where("ClientMessageId", "=", clientMessageId)
        .executeTakeFirst(),
    );
    return row === undefined ? undefined : toMessage(row);
  }

  async findAfter(roomId: string, afterSequence: number, limit: number): Promise<ChatMessageEntity[]> {
    if (!isGuid(roomId)) return [];
    const top = topLimit(limit); // TOP (n) is inlined into the SQL text: validate before the query
    const rows = await runQuery(() =>
      this.db
        .selectFrom("ChatMessages")
        .selectAll()
        .where("RoomId", "=", roomId)
        .where("Sequence", ">", afterSequence)
        .orderBy("Sequence", "asc")
        .top(top)
        .execute(),
    );
    return rows.map(toMessage);
  }

  async findBefore(roomId: string, beforeSequence: number | undefined, limit: number): Promise<ChatMessageEntity[]> {
    if (!isGuid(roomId)) return [];
    const top = topLimit(limit);
    const rows = await runQuery(() => {
      let query = this.db.selectFrom("ChatMessages").selectAll().where("RoomId", "=", roomId);
      if (beforeSequence !== undefined) query = query.where("Sequence", "<", beforeSequence);
      // The newest `limit` older messages (a backwards range scan on the primary key)...
      return query.orderBy("Sequence", "desc").top(top).execute();
    });
    // ...returned oldest first, like the in-memory implementation.
    return rows.reverse().map(toMessage);
  }

  async lastSequence(roomId: string): Promise<number> {
    if (!isGuid(roomId)) return 0;
    const row = await runQuery(() =>
      this.db.selectFrom("ChatRooms").select("LastSequence").where("Id", "=", roomId).executeTakeFirst(),
    );
    return row?.LastSequence ?? 0;
  }
}
