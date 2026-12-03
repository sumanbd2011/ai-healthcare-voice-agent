import { sql, type Kysely } from "kysely";

/**
 * Creates the patient tables:
 *   dbo.PatientMrnSequence  the MRN counter (decision D5: "MRN-000001", from a SEQUENCE)
 *   dbo.Patients            patient records (PHI)
 *   dbo.PhiAccessLog        append-only audit of who revealed which PHI field, and when
 * Frozen history: never edit after it has run; change the schema with a new migration.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  // A SEQUENCE hands out numbers outside any transaction, so concurrent inserts never wait for
  // each other. A rolled-back insert burns its number: MRNs may have gaps, which is fine for an
  // identifier (unlike chat sequence numbers). CACHE keeps a few numbers in memory for speed.
  await sql`CREATE SEQUENCE dbo.PatientMrnSequence AS INT START WITH 1 INCREMENT BY 1 NO CYCLE CACHE 20`.execute(db);

  await sql`
    CREATE TABLE dbo.Patients (
      Id                UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_Patients_Id DEFAULT NEWSEQUENTIALID(),
      -- The database assigns the MRN; the application never sends one.
      Mrn               VARCHAR(20)      NOT NULL
        CONSTRAINT DF_Patients_Mrn DEFAULT (CONCAT('MRN-', FORMAT(NEXT VALUE FOR dbo.PatientMrnSequence, 'D6'))),
      FirstName         NVARCHAR(100)    NOT NULL,
      LastName          NVARCHAR(100)    NOT NULL,
      DateOfBirth       DATE             NOT NULL,
      Phone             VARCHAR(16)      NOT NULL,
      Email             NVARCHAR(254)    NULL,
      PreferredLanguage VARCHAR(10)      NOT NULL CONSTRAINT DF_Patients_PreferredLanguage DEFAULT ('en'),
      -- The patient's own login, if any. Binary collation: user IDs are case-sensitive.
      UserId            NVARCHAR(64)     COLLATE Latin1_General_100_BIN2 NULL,
      CreatedAt         DATETIME2(3)     NOT NULL CONSTRAINT DF_Patients_CreatedAt DEFAULT SYSUTCDATETIME(),
      UpdatedAt         DATETIME2(3)     NOT NULL CONSTRAINT DF_Patients_UpdatedAt DEFAULT SYSUTCDATETIME(),
      RowVersion        ROWVERSION       NOT NULL,

      CONSTRAINT PK_Patients PRIMARY KEY CLUSTERED (Id),
      CONSTRAINT UQ_Patients_Mrn UNIQUE (Mrn),
      CONSTRAINT CK_Patients_Mrn CHECK (Mrn LIKE 'MRN-[0-9][0-9][0-9][0-9][0-9][0-9]%'),
      -- E.164: "+", a non-zero digit, then digits only.
      CONSTRAINT CK_Patients_Phone CHECK (Phone LIKE '+[1-9]%' AND Phone NOT LIKE '+%[^0-9]%' AND LEN(Phone) BETWEEN 9 AND 16),
      CONSTRAINT CK_Patients_DateOfBirth CHECK (DateOfBirth >= '1900-01-01')
    )
  `.execute(db);

  // Caller lookup: "who is calling from +8801711000111?" must be an index seek, not a scan.
  await sql`CREATE NONCLUSTERED INDEX IX_Patients_Phone ON dbo.Patients (Phone)`.execute(db);
  await sql`CREATE NONCLUSTERED INDEX IX_Patients_LastName_FirstName ON dbo.Patients (LastName, FirstName)`.execute(db);
  // One record per login; patients without a login (NULL) are not in the index at all.
  await sql`CREATE UNIQUE NONCLUSTERED INDEX UX_Patients_UserId ON dbo.Patients (UserId) WHERE UserId IS NOT NULL`.execute(db);

  await sql`
    CREATE TABLE dbo.PhiAccessLog (
      Id         BIGINT           NOT NULL IDENTITY(1, 1),
      -- No foreign key on purpose: the audit trail must outlive a deleted patient record.
      PatientId  UNIQUEIDENTIFIER NOT NULL,
      Field      VARCHAR(30)      NOT NULL,
      Action     VARCHAR(20)      NOT NULL,
      ActorId    NVARCHAR(64)     COLLATE Latin1_General_100_BIN2 NOT NULL,
      ActorRoles VARCHAR(200)     NOT NULL,
      RequestId  VARCHAR(64)      NULL,
      AccessedAt DATETIME2(3)     NOT NULL CONSTRAINT DF_PhiAccessLog_AccessedAt DEFAULT SYSUTCDATETIME(),
      -- Deliberately no column for the revealed VALUE.

      CONSTRAINT PK_PhiAccessLog PRIMARY KEY CLUSTERED (Id),
      CONSTRAINT CK_PhiAccessLog_Field CHECK (Field IN ('dateOfBirth', 'phone', 'email')),
      CONSTRAINT CK_PhiAccessLog_Action CHECK (Action IN ('reveal'))
    )
  `.execute(db);
  await sql`CREATE NONCLUSTERED INDEX IX_PhiAccessLog_PatientId_AccessedAt ON dbo.PhiAccessLog (PatientId, AccessedAt DESC)`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE dbo.PhiAccessLog`.execute(db);
  await sql`DROP TABLE dbo.Patients`.execute(db);
  await sql`DROP SEQUENCE dbo.PatientMrnSequence`.execute(db);
}
