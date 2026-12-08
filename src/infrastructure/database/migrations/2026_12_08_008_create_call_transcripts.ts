import { sql, type Kysely } from "kysely";

/**
 * Call transcripts (step 5.4, decision D11: no call audio is stored; transcripts are, for a limited time).
 *
 *   dbo.CallTranscriptSegments  one row per FINAL utterance, numbered per call (Sequence 1, 2, 3 … no gaps)
 *   dbo.TranscriptAccessLog     append-only audit of who read which call's transcript, and when
 *
 * - Text is PHI: never logged. It is stored AFTER redaction (payment card and ID numbers removed).
 * - Sequence: assigned under a lock on the call row (UPDLOCK, HOLDLOCK) as MAX + 1; UQ_… is the backstop.
 * - Retention: the maintenance task deletes segments whose CreatedAt is older than
 *   TRANSCRIPT_RETENTION_DAYS (IX_…_CreatedAt keeps that cheap). Deleting a call deletes its segments.
 * - TranscriptAccessLog has no foreign key on purpose: the audit must outlive the transcript and the call.
 * Frozen history: never edit after it has run; change the schema with a new migration.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE dbo.CallTranscriptSegments (
      Id          UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_CallTranscriptSegments_Id DEFAULT NEWSEQUENTIALID(),
      CallId      UNIQUEIDENTIFIER NOT NULL,
      Sequence    INT              NOT NULL,
      Speaker     VARCHAR(10)      NOT NULL,
      -- PHI (redacted before it is stored). Never log.
      Text        NVARCHAR(4000)   NOT NULL,
      StartMs     INT              NOT NULL,
      EndMs       INT              NOT NULL,
      Confidence  REAL             NULL,
      Redactions  INT              NOT NULL CONSTRAINT DF_CallTranscriptSegments_Redactions DEFAULT (0),
      CreatedAt   DATETIME2(3)     NOT NULL,

      CONSTRAINT PK_CallTranscriptSegments PRIMARY KEY CLUSTERED (Id),
      CONSTRAINT UQ_CallTranscriptSegments_CallId_Sequence UNIQUE (CallId, Sequence),
      CONSTRAINT FK_CallTranscriptSegments_Calls FOREIGN KEY (CallId) REFERENCES dbo.Calls (Id) ON DELETE CASCADE,
      CONSTRAINT CK_CallTranscriptSegments_Sequence CHECK (Sequence >= 1),
      CONSTRAINT CK_CallTranscriptSegments_Speaker CHECK (Speaker IN ('caller', 'agent')),
      CONSTRAINT CK_CallTranscriptSegments_Times CHECK (StartMs >= 0 AND EndMs >= StartMs),
      CONSTRAINT CK_CallTranscriptSegments_Confidence CHECK (Confidence IS NULL OR (Confidence >= 0 AND Confidence <= 1)),
      CONSTRAINT CK_CallTranscriptSegments_Redactions CHECK (Redactions >= 0)
    )
  `.execute(db);
  await sql`CREATE NONCLUSTERED INDEX IX_CallTranscriptSegments_CreatedAt ON dbo.CallTranscriptSegments (CreatedAt)`.execute(db);

  await sql`
    CREATE TABLE dbo.TranscriptAccessLog (
      Id         BIGINT           NOT NULL IDENTITY(1, 1),
      -- No foreign key on purpose: the audit trail outlives the call and its transcript.
      CallId     UNIQUEIDENTIFIER NOT NULL,
      ActorId    NVARCHAR(64)     COLLATE Latin1_General_100_BIN2 NOT NULL,
      ActorRoles VARCHAR(200)     NOT NULL,
      RequestId  VARCHAR(64)      NULL,
      AccessedAt DATETIME2(3)     NOT NULL CONSTRAINT DF_TranscriptAccessLog_AccessedAt DEFAULT SYSUTCDATETIME(),
      -- Deliberately no column for the text that was read.

      CONSTRAINT PK_TranscriptAccessLog PRIMARY KEY CLUSTERED (Id)
    )
  `.execute(db);
  await sql`CREATE NONCLUSTERED INDEX IX_TranscriptAccessLog_CallId_AccessedAt ON dbo.TranscriptAccessLog (CallId, AccessedAt)`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE dbo.TranscriptAccessLog`.execute(db);
  await sql`DROP TABLE dbo.CallTranscriptSegments`.execute(db);
}
