import assert from "node:assert/strict";

import type { Kysely } from "kysely";

import { describeChatRepositoryContract } from "../contracts/chat-repository.contract.js";
import { integrationSkip, loadIntegrationConfig } from "../helpers/integration.js";

process.env["LOG_LEVEL"] = "error";
const { createDatabase } = await import("../../src/infrastructure/database/database.js");
const { createMigrator } = await import("../../src/infrastructure/database/migrator.js");
const { SqlServerChatMessageRepository, SqlServerChatRoomRepository } = await import(
  "../../src/modules/chat/chat.sqlserver.repository.js"
);
type Database = import("../../src/infrastructure/database/database.types.js").Database;

let db: Kysely<Database> | undefined;

async function database(): Promise<Kysely<Database>> {
  if (db === undefined) {
    db = createDatabase(loadIntegrationConfig().settings);
    const { error } = await createMigrator(db).migrateToLatest();
    assert.equal(error, undefined);
  }
  return db;
}

/** Deleting the rooms cascades to members and messages (ON DELETE CASCADE). */
async function emptyChatTables(connection: Kysely<Database>): Promise<void> {
  await connection.deleteFrom("ChatRooms").execute();
}

describeChatRepositoryContract("SQL Server (VoiceAgentTest)", {
  skip: integrationSkip,
  create: async () => {
    const connection = await database();
    await emptyChatTables(connection);
    return { rooms: new SqlServerChatRoomRepository(connection), messages: new SqlServerChatMessageRepository(connection) };
  },
  close: async () => {
    if (db === undefined) return;
    await emptyChatTables(db);
    await db.destroy();
  },
});
