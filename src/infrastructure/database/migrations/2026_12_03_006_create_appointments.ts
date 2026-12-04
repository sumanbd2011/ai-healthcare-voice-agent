import { sql, type Kysely } from "kysely";

/**
 * Creates dbo.Appointments.
 *
 * Double booking is made IMPOSSIBLE by the database, not just unlikely by the code:
 *   UX_Appointments_DoctorId_StartsAt_Booked  UNIQUE (DoctorId, StartsAt) WHERE Status = 'booked'
 * A second booked row for the same doctor and slot start fails with error 2601, however the
 * requests race. Cancelled rows are outside the filter, so a cancelled slot can be booked again.
 *
 * Retried POSTs: UQ_Appointments_CreatedBy_IdempotencyKey makes (who, Idempotency-Key) unique;
 * RequestHash (SHA-256 of the normalized body) tells a true retry from a reused key.
 * Frozen history: never edit after it has run; change the schema with a new migration.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE dbo.Appointments (
      Id             UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_Appointments_Id DEFAULT NEWSEQUENTIALID(),
      DoctorId       UNIQUEIDENTIFIER NOT NULL,
      PatientId      UNIQUEIDENTIFIER NOT NULL,
      -- UTC instants, half-open: [StartsAt, EndsAt). EndsAt = StartsAt + the slot length at booking time.
      StartsAt       DATETIME2(3)     NOT NULL,
      EndsAt         DATETIME2(3)     NOT NULL,
      Status         VARCHAR(20)      NOT NULL CONSTRAINT DF_Appointments_Status DEFAULT ('booked'),
      -- Reason for the visit: may contain PHI. Never log it.
      Reason         NVARCHAR(500)    NULL,
      CreatedBy      NVARCHAR(64)     COLLATE Latin1_General_100_BIN2 NOT NULL,
      IdempotencyKey VARCHAR(100)     COLLATE Latin1_General_100_BIN2 NOT NULL,
      RequestHash    CHAR(64)         COLLATE Latin1_General_100_BIN2 NOT NULL,
      CreatedAt      DATETIME2(3)     NOT NULL,
      UpdatedAt      DATETIME2(3)     NOT NULL,
      CancelledAt    DATETIME2(3)     NULL,
      CancelledBy    NVARCHAR(64)     COLLATE Latin1_General_100_BIN2 NULL,
      RowVersion     ROWVERSION       NOT NULL,

      CONSTRAINT PK_Appointments PRIMARY KEY CLUSTERED (Id),
      -- Deleting a doctor or a patient deletes their appointments (a soft delete is future work).
      CONSTRAINT FK_Appointments_Doctors FOREIGN KEY (DoctorId) REFERENCES dbo.Doctors (Id) ON DELETE CASCADE,
      CONSTRAINT FK_Appointments_Patients FOREIGN KEY (PatientId) REFERENCES dbo.Patients (Id) ON DELETE CASCADE,
      CONSTRAINT UQ_Appointments_CreatedBy_IdempotencyKey UNIQUE (CreatedBy, IdempotencyKey),
      CONSTRAINT CK_Appointments_Range CHECK (EndsAt > StartsAt),
      CONSTRAINT CK_Appointments_Status CHECK (Status IN ('booked', 'cancelled')),
      CONSTRAINT CK_Appointments_Cancelled CHECK (
        (Status = 'booked' AND CancelledAt IS NULL AND CancelledBy IS NULL) OR
        (Status = 'cancelled' AND CancelledAt IS NOT NULL AND CancelledBy IS NOT NULL)
      )
    )
  `.execute(db);

  // THE double-booking guard (see above). Also the index for "booked slots of a doctor".
  await sql`
    CREATE UNIQUE NONCLUSTERED INDEX UX_Appointments_DoctorId_StartsAt_Booked
      ON dbo.Appointments (DoctorId, StartsAt) INCLUDE (EndsAt) WHERE Status = 'booked'
  `.execute(db);
  // Lists: a doctor's day (all statuses), a patient's history, the clinic's day (dashboard).
  await sql`CREATE NONCLUSTERED INDEX IX_Appointments_DoctorId_StartsAt ON dbo.Appointments (DoctorId, StartsAt)`.execute(db);
  await sql`CREATE NONCLUSTERED INDEX IX_Appointments_PatientId_StartsAt ON dbo.Appointments (PatientId, StartsAt)`.execute(db);
  await sql`CREATE NONCLUSTERED INDEX IX_Appointments_StartsAt ON dbo.Appointments (StartsAt) INCLUDE (Status, DoctorId)`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE dbo.Appointments`.execute(db);
}
