import { sql, type Kysely } from "kysely";

/**
 * Creates dbo.Doctors, matching DoctorEntity and the Zod limits in doctor.schemas.ts.
 *
 * A migration is frozen history: never edit it after it has run anywhere. Change the
 * schema with a NEW migration. That is also why the specialization list is written out
 * here instead of imported from doctor.constants.ts: if the constant changes later, this
 * file must still describe what was created on 2026-12-03.
 *
 * Plain T-SQL (Kysely's `sql` tag, nothing interpolated) because SQL Server types such as
 * NVARCHAR, UNIQUEIDENTIFIER and ROWVERSION, and named constraints, read best as-is.
 * Kysely runs all pending migrations in one transaction: SQL Server supports
 * transactional DDL, so a failure rolls everything back.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE dbo.Doctors (
      Id                     UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_Doctors_Id DEFAULT NEWSEQUENTIALID(),
      FirstName              NVARCHAR(100)    NOT NULL,
      LastName               NVARCHAR(100)    NOT NULL,
      Email                  NVARCHAR(254)    NOT NULL,
      Phone                  NVARCHAR(16)     NOT NULL,
      Specialization         NVARCHAR(50)     NOT NULL,
      LicenseNumber          NVARCHAR(20)     NOT NULL,
      YearsOfExperience      TINYINT          NOT NULL,
      IsAcceptingNewPatients BIT              NOT NULL CONSTRAINT DF_Doctors_IsAcceptingNewPatients DEFAULT (1),
      InternalNotes          NVARCHAR(1000)   NULL,
      CreatedAt              DATETIME2(3)     NOT NULL CONSTRAINT DF_Doctors_CreatedAt DEFAULT SYSUTCDATETIME(),
      UpdatedAt              DATETIME2(3)     NOT NULL CONSTRAINT DF_Doctors_UpdatedAt DEFAULT SYSUTCDATETIME(),
      RowVersion             ROWVERSION       NOT NULL,

      CONSTRAINT PK_Doctors PRIMARY KEY CLUSTERED (Id),
      CONSTRAINT UQ_Doctors_Email UNIQUE (Email),
      CONSTRAINT UQ_Doctors_LicenseNumber UNIQUE (LicenseNumber),
      CONSTRAINT CK_Doctors_Specialization CHECK (Specialization IN (
        N'cardiology', N'dermatology', N'family-medicine', N'general-practice',
        N'neurology', N'orthopedics', N'pediatrics', N'psychiatry'
      )),
      CONSTRAINT CK_Doctors_YearsOfExperience CHECK (YearsOfExperience BETWEEN 0 AND 70)
    )
  `.execute(db);

  // Default listing: ORDER BY LastName, Id. A non-unique index silently carries the
  // clustered key (Id), so this index is already sorted exactly that way.
  await sql`CREATE NONCLUSTERED INDEX IX_Doctors_LastName ON dbo.Doctors (LastName)`.execute(db);

  // Filter by specialization, then the default sort: one index seek, rows already ordered.
  await sql`CREATE NONCLUSTERED INDEX IX_Doctors_Specialization_LastName ON dbo.Doctors (Specialization, LastName)`.execute(db);

  // "Newest first" (sortBy=createdAt).
  await sql`CREATE NONCLUSTERED INDEX IX_Doctors_CreatedAt ON dbo.Doctors (CreatedAt)`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Dropping the table also drops its indexes and constraints.
  await sql`DROP TABLE dbo.Doctors`.execute(db);
}
