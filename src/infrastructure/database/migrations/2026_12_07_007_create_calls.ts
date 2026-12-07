import { sql, type Kysely } from "kysely";

/**
 * Creates dbo.Calls: one row per phone call (Twilio CallSid).
 *
 * - FromNumber / ToNumber are PHI (a caller's phone number identifies them): never logged, and the
 *   API returns them masked (last 4 digits).
 * - PatientId is the caller lookup (exactly one patient with that phone); deleting the patient keeps
 *   the call history (ON DELETE SET NULL).
 * - StreamTokenHash: lowercase hex SHA-256 of the one-time token put in the TwiML <Stream> parameters. The Media
 *   Stream must present it (consumed once, before StreamTokenExpiresAt), so a replayed handshake can't
 *   attach to a call. Only the hash is stored.
 * Frozen history: never edit after it has run; change the schema with a new migration.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE dbo.Calls (
      Id                   UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_Calls_Id DEFAULT NEWSEQUENTIALID(),
      CallSid              CHAR(34)         COLLATE Latin1_General_100_BIN2 NOT NULL,
      AccountSid           CHAR(34)         COLLATE Latin1_General_100_BIN2 NOT NULL,
      Direction            VARCHAR(20)      NOT NULL,
      -- PHI. Never log; the API masks them.
      FromNumber           NVARCHAR(64)     NOT NULL,
      ToNumber             NVARCHAR(64)     NOT NULL,
      Status               VARCHAR(20)      NOT NULL,
      PatientId            UNIQUEIDENTIFIER NULL,
      CallerMatch          VARCHAR(10)      NOT NULL,
      StartedAt            DATETIME2(3)     NOT NULL,
      AnsweredAt           DATETIME2(3)     NULL,
      EndedAt              DATETIME2(3)     NULL,
      DurationSeconds      INT              NULL,
      StreamSid            CHAR(34)         COLLATE Latin1_General_100_BIN2 NULL,
      StreamStartedAt      DATETIME2(3)     NULL,
      StreamEndedAt        DATETIME2(3)     NULL,
      MediaFrames          INT              NOT NULL CONSTRAINT DF_Calls_MediaFrames DEFAULT (0),
      MediaBytes           BIGINT           NOT NULL CONSTRAINT DF_Calls_MediaBytes DEFAULT (0),
      StreamTokenHash      CHAR(64)         COLLATE Latin1_General_100_BIN2 NULL,
      StreamTokenExpiresAt DATETIME2(3)     NULL,
      CreatedAt            DATETIME2(3)     NOT NULL,
      UpdatedAt            DATETIME2(3)     NOT NULL,
      RowVersion           ROWVERSION       NOT NULL,

      CONSTRAINT PK_Calls PRIMARY KEY CLUSTERED (Id),
      CONSTRAINT UQ_Calls_CallSid UNIQUE (CallSid),
      CONSTRAINT FK_Calls_Patients FOREIGN KEY (PatientId) REFERENCES dbo.Patients (Id) ON DELETE SET NULL,
      CONSTRAINT CK_Calls_Status CHECK (Status IN ('queued', 'initiated', 'ringing', 'in-progress', 'completed', 'busy', 'failed', 'no-answer', 'canceled')),
      CONSTRAINT CK_Calls_Direction CHECK (Direction IN ('inbound', 'outbound-api', 'outbound-dial')),
      CONSTRAINT CK_Calls_CallerMatch CHECK (CallerMatch IN ('none', 'single', 'multiple')),
      CONSTRAINT CK_Calls_Duration CHECK (DurationSeconds IS NULL OR DurationSeconds >= 0),
      CONSTRAINT CK_Calls_Media CHECK (MediaFrames >= 0 AND MediaBytes >= 0),
      CONSTRAINT CK_Calls_StreamTokenHash CHECK (StreamTokenHash NOT LIKE '%[^0-9a-f]%'),
      CONSTRAINT CK_Calls_StreamToken CHECK (
        (StreamTokenHash IS NULL AND StreamTokenExpiresAt IS NULL) OR (StreamTokenHash IS NOT NULL AND StreamTokenExpiresAt IS NOT NULL)
      )
    )
  `.execute(db);

  // Call history (newest first) and the live list (calls not ended yet).
  await sql`CREATE NONCLUSTERED INDEX IX_Calls_StartedAt ON dbo.Calls (StartedAt) INCLUDE (Status)`.execute(db);
  await sql`
    CREATE NONCLUSTERED INDEX IX_Calls_Active ON dbo.Calls (StartedAt)
      WHERE Status IN ('queued', 'initiated', 'ringing', 'in-progress')
  `.execute(db);
  await sql`CREATE NONCLUSTERED INDEX IX_Calls_PatientId_StartedAt ON dbo.Calls (PatientId, StartedAt)`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE dbo.Calls`.execute(db);
}
