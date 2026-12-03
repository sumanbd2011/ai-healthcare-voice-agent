import { sql, type Kysely } from "kysely";

/**
 * Creates the two short-lived tables that make the service safe to run as several instances:
 *   dbo.RealtimeTickets   one-time WebSocket tickets (only the SHA-256 hash is stored)
 *   dbo.IdempotencyKeys   which webhook events were already claimed/handled
 * Both rows expire; the MaintenanceService deletes expired rows in small batches, which is
 * why each table has an index on ExpiresAt.
 * Frozen history: never edit after it has run; change the schema with a new migration.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE dbo.RealtimeTickets (
      -- hex(SHA-256(ticket)). The ticket itself is never stored, so a backup or a SELECT
      -- can't be replayed as a login.
      TokenHash  CHAR(64)      COLLATE Latin1_General_100_BIN2 NOT NULL,
      UserId     NVARCHAR(64)  COLLATE Latin1_General_100_BIN2 NOT NULL,
      -- The user's roles when the ticket was issued, comma-separated (e.g. "doctor,admin").
      Roles      VARCHAR(200)  NOT NULL,
      AuthMethod VARCHAR(10)   NOT NULL,
      ExpiresAt  DATETIME2(3)  NOT NULL,
      CreatedAt  DATETIME2(3)  NOT NULL CONSTRAINT DF_RealtimeTickets_CreatedAt DEFAULT SYSUTCDATETIME(),

      CONSTRAINT PK_RealtimeTickets PRIMARY KEY CLUSTERED (TokenHash),
      CONSTRAINT CK_RealtimeTickets_TokenHash CHECK (TokenHash NOT LIKE '%[^0-9a-f]%'),
      CONSTRAINT CK_RealtimeTickets_AuthMethod CHECK (AuthMethod IN ('mock', 'jwt'))
    )
  `.execute(db);
  await sql`CREATE NONCLUSTERED INDEX IX_RealtimeTickets_ExpiresAt ON dbo.RealtimeTickets (ExpiresAt)`.execute(db);

  await sql`
    CREATE TABLE dbo.IdempotencyKeys (
      -- "provider:eventId", e.g. "internal:evt_123". Case-sensitive, like the in-memory Map.
      IdempotencyKey NVARCHAR(200) COLLATE Latin1_General_100_BIN2 NOT NULL,
      State          VARCHAR(12)   NOT NULL,
      -- Short, non-sensitive label of how the first attempt ended ("processed", "ignored").
      Outcome        NVARCHAR(50)  NULL,
      FirstSeenAt    DATETIME2(3)  NOT NULL,
      CompletedAt    DATETIME2(3)  NULL,
      ExpiresAt      DATETIME2(3)  NOT NULL,

      -- The primary key IS the claim: of two concurrent INSERTs for one key, exactly one succeeds.
      CONSTRAINT PK_IdempotencyKeys PRIMARY KEY CLUSTERED (IdempotencyKey),
      CONSTRAINT CK_IdempotencyKeys_State CHECK (State IN ('in-progress', 'completed')),
      CONSTRAINT CK_IdempotencyKeys_Completed CHECK (
        (State = 'in-progress' AND CompletedAt IS NULL) OR (State = 'completed' AND CompletedAt IS NOT NULL)
      ),
      CONSTRAINT CK_IdempotencyKeys_ExpiresAt CHECK (ExpiresAt >= FirstSeenAt)
    )
  `.execute(db);
  await sql`CREATE NONCLUSTERED INDEX IX_IdempotencyKeys_ExpiresAt ON dbo.IdempotencyKeys (ExpiresAt)`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE dbo.IdempotencyKeys`.execute(db);
  await sql`DROP TABLE dbo.RealtimeTickets`.execute(db);
}
