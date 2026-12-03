import { sql, type Kysely } from "kysely";

/**
 * Creates the doctor availability tables:
 *   dbo.DoctorSchedules    one row per doctor: slot length + version (the ETag)
 *   dbo.DoctorWeeklyHours  the weekly rules, in the clinic's LOCAL wall-clock time (TIME)
 *   dbo.DoctorTimeOff      absences as exact UTC ranges [StartsAt, EndsAt)
 * Weekly hours are local on purpose: "Mondays 09:00" must stay 09:00 after a DST change, so it
 * cannot be stored as a UTC time. Time-off is a real span of time, so it is stored in UTC.
 * Frozen history: never edit after it has run; change the schema with a new migration.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE dbo.DoctorSchedules (
      DoctorId    UNIQUEIDENTIFIER NOT NULL,
      SlotMinutes SMALLINT         NOT NULL,
      UpdatedAt   DATETIME2(3)     NOT NULL CONSTRAINT DF_DoctorSchedules_UpdatedAt DEFAULT SYSUTCDATETIME(),
      RowVersion  ROWVERSION       NOT NULL,

      CONSTRAINT PK_DoctorSchedules PRIMARY KEY CLUSTERED (DoctorId),
      CONSTRAINT FK_DoctorSchedules_Doctors FOREIGN KEY (DoctorId) REFERENCES dbo.Doctors (Id) ON DELETE CASCADE,
      CONSTRAINT CK_DoctorSchedules_SlotMinutes CHECK (SlotMinutes IN (10, 15, 20, 30, 45, 60))
    )
  `.execute(db);

  await sql`
    CREATE TABLE dbo.DoctorWeeklyHours (
      DoctorId  UNIQUEIDENTIFIER NOT NULL,
      -- ISO day number: 1 = Monday ... 7 = Sunday (independent of SET DATEFIRST).
      DayOfWeek TINYINT          NOT NULL,
      -- Local wall-clock times in CLINIC_TIMEZONE. TIME(0): whole seconds, no date, no zone.
      StartTime TIME(0)          NOT NULL,
      EndTime   TIME(0)          NOT NULL,

      CONSTRAINT PK_DoctorWeeklyHours PRIMARY KEY CLUSTERED (DoctorId, DayOfWeek, StartTime),
      CONSTRAINT FK_DoctorWeeklyHours_DoctorSchedules FOREIGN KEY (DoctorId)
        REFERENCES dbo.DoctorSchedules (DoctorId) ON DELETE CASCADE,
      CONSTRAINT CK_DoctorWeeklyHours_DayOfWeek CHECK (DayOfWeek BETWEEN 1 AND 7),
      -- Same-day intervals only (no overnight shifts).
      CONSTRAINT CK_DoctorWeeklyHours_Range CHECK (EndTime > StartTime)
    )
  `.execute(db);

  await sql`
    CREATE TABLE dbo.DoctorTimeOff (
      Id        UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_DoctorTimeOff_Id DEFAULT NEWSEQUENTIALID(),
      DoctorId  UNIQUEIDENTIFIER NOT NULL,
      -- UTC instants, half-open: [StartsAt, EndsAt).
      StartsAt  DATETIME2(3)     NOT NULL,
      EndsAt    DATETIME2(3)     NOT NULL,
      Reason    NVARCHAR(200)    NULL,
      CreatedBy NVARCHAR(64)     COLLATE Latin1_General_100_BIN2 NOT NULL,
      CreatedAt DATETIME2(3)     NOT NULL CONSTRAINT DF_DoctorTimeOff_CreatedAt DEFAULT SYSUTCDATETIME(),

      -- Nonclustered PK: rows are read per doctor by time, so that is the clustered order.
      CONSTRAINT PK_DoctorTimeOff PRIMARY KEY NONCLUSTERED (Id),
      CONSTRAINT FK_DoctorTimeOff_Doctors FOREIGN KEY (DoctorId) REFERENCES dbo.Doctors (Id) ON DELETE CASCADE,
      CONSTRAINT CK_DoctorTimeOff_Range CHECK (EndsAt > StartsAt)
    )
  `.execute(db);
  await sql`CREATE CLUSTERED INDEX IX_DoctorTimeOff_DoctorId_StartsAt ON dbo.DoctorTimeOff (DoctorId, StartsAt)`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE dbo.DoctorTimeOff`.execute(db);
  await sql`DROP TABLE dbo.DoctorWeeklyHours`.execute(db);
  await sql`DROP TABLE dbo.DoctorSchedules`.execute(db);
}
