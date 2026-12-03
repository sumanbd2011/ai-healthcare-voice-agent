import { sql, type Kysely } from "kysely";

/**
 * Creates the chat tables: dbo.ChatRooms, dbo.ChatRoomMembers, dbo.ChatMessages.
 * Matches ChatRoomEntity / ChatMessageEntity and the Zod limits in chat.schemas.ts.
 * Frozen history: never edit after it has run; change the schema with a new migration.
 *
 * Identifiers that come from users or clients (user IDs, clientMessageId) use the BINARY
 * collation Latin1_General_100_BIN2: "User-A" and "user-a" are different users, exactly
 * as in memory. The database default (..._CI_AS) would silently treat them as one.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE dbo.ChatRooms (
      Id           UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_ChatRooms_Id DEFAULT NEWSEQUENTIALID(),
      Name         NVARCHAR(100)    NOT NULL,
      Type         VARCHAR(10)      NOT NULL,
      CreatedBy    NVARCHAR(64)     COLLATE Latin1_General_100_BIN2 NOT NULL,
      CreatedAt    DATETIME2(3)     NOT NULL CONSTRAINT DF_ChatRooms_CreatedAt DEFAULT SYSUTCDATETIME(),
      -- The room's message counter. Appending a message increments it in the same transaction
      -- as the INSERT, so sequences are 1, 2, 3, ... with no gaps and no duplicates.
      LastSequence INT              NOT NULL CONSTRAINT DF_ChatRooms_LastSequence DEFAULT (0),
      -- "smaller|larger" of the two member IDs for a direct room, NULL for a group room.
      DirectKey    NVARCHAR(129)    COLLATE Latin1_General_100_BIN2 NULL,

      CONSTRAINT PK_ChatRooms PRIMARY KEY CLUSTERED (Id),
      CONSTRAINT CK_ChatRooms_Type CHECK (Type IN ('direct', 'group')),
      CONSTRAINT CK_ChatRooms_DirectKey CHECK ((Type = 'direct' AND DirectKey IS NOT NULL) OR (Type = 'group' AND DirectKey IS NULL)),
      CONSTRAINT CK_ChatRooms_LastSequence CHECK (LastSequence >= 0)
    )
  `.execute(db);

  // At most ONE direct room per pair of users, enforced by the database (no race window).
  // Filtered: group rooms (DirectKey NULL) are not part of the index at all.
  await sql`
    CREATE UNIQUE NONCLUSTERED INDEX UX_ChatRooms_DirectKey ON dbo.ChatRooms (DirectKey) WHERE DirectKey IS NOT NULL
  `.execute(db);

  await sql`
    CREATE TABLE dbo.ChatRoomMembers (
      RoomId  UNIQUEIDENTIFIER NOT NULL,
      UserId  NVARCHAR(64)     COLLATE Latin1_General_100_BIN2 NOT NULL,
      -- Keeps memberIds in the order members joined (creator first).
      Ordinal INT              NOT NULL,
      AddedAt DATETIME2(3)     NOT NULL CONSTRAINT DF_ChatRoomMembers_AddedAt DEFAULT SYSUTCDATETIME(),

      CONSTRAINT PK_ChatRoomMembers PRIMARY KEY CLUSTERED (RoomId, UserId),
      CONSTRAINT FK_ChatRoomMembers_ChatRooms FOREIGN KEY (RoomId) REFERENCES dbo.ChatRooms (Id) ON DELETE CASCADE
    )
  `.execute(db);

  // "Which rooms is this user in?" (room list, presence audience). The clustered key (RoomId)
  // is carried along automatically, so this index answers the question on its own.
  await sql`CREATE NONCLUSTERED INDEX IX_ChatRoomMembers_UserId ON dbo.ChatRoomMembers (UserId)`.execute(db);

  await sql`
    CREATE TABLE dbo.ChatMessages (
      RoomId          UNIQUEIDENTIFIER NOT NULL,
      Sequence        INT              NOT NULL,
      Id              UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_ChatMessages_Id DEFAULT NEWSEQUENTIALID(),
      SenderId        NVARCHAR(64)     COLLATE Latin1_General_100_BIN2 NOT NULL,
      ClientMessageId VARCHAR(64)      COLLATE Latin1_General_100_BIN2 NOT NULL,
      Text            NVARCHAR(2000)   NOT NULL,
      CreatedAt       DATETIME2(3)     NOT NULL CONSTRAINT DF_ChatMessages_CreatedAt DEFAULT SYSUTCDATETIME(),

      -- History and resume read "room R, sequence > N" or "< N": a range scan on this key.
      CONSTRAINT PK_ChatMessages PRIMARY KEY CLUSTERED (RoomId, Sequence),
      CONSTRAINT UQ_ChatMessages_Id UNIQUE (Id),
      -- The idempotency key: a retried send can never create a second message.
      CONSTRAINT UQ_ChatMessages_ClientMessageId UNIQUE (RoomId, SenderId, ClientMessageId),
      CONSTRAINT CK_ChatMessages_Sequence CHECK (Sequence >= 1),
      CONSTRAINT FK_ChatMessages_ChatRooms FOREIGN KEY (RoomId) REFERENCES dbo.ChatRooms (Id) ON DELETE CASCADE
    )
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Children first (foreign keys).
  await sql`DROP TABLE dbo.ChatMessages`.execute(db);
  await sql`DROP TABLE dbo.ChatRoomMembers`.execute(db);
  await sql`DROP TABLE dbo.ChatRooms`.execute(db);
}
