import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { sql, type Kysely } from "kysely";
import { NO_MIGRATIONS, type Migrator } from "kysely/migration";

import { integrationSkip, loadIntegrationConfig } from "../helpers/integration.js";

process.env["LOG_LEVEL"] = "error";
const { createDatabase } = await import("../../src/infrastructure/database/database.js");
const { createMigrator, MIGRATION_TABLE } = await import("../../src/infrastructure/database/migrator.js");
const { migrations } = await import("../../src/infrastructure/database/migrations/index.js");
type Database = import("../../src/infrastructure/database/database.types.js").Database;

const DOCTORS_MIGRATION = "2026_12_03_001_create_doctors";
/** Every table the migrations create. */
const ALL_TABLES = [
  "Doctors",
  "ChatRooms",
  "ChatRoomMembers",
  "ChatMessages",
  "RealtimeTickets",
  "IdempotencyKeys",
  "Patients",
  "PhiAccessLog",
  "DoctorSchedules",
  "DoctorWeeklyHours",
  "DoctorTimeOff",
  "Appointments",
] as const;

describe("Migrations (VoiceAgentTest)", { skip: integrationSkip }, () => {
  let db: Kysely<Database>;
  let migrator: Migrator;

  const tableExists = async (name: string): Promise<boolean> => {
    const { rows } = await sql<{ id: number | null }>`SELECT OBJECT_ID(${`dbo.${name}`}, N'U') AS id`.execute(db);
    return rows[0]?.id !== null;
  };

  before(async () => {
    db = createDatabase(loadIntegrationConfig().settings);
    migrator = createMigrator(db);
    const { error } = await migrator.migrateToLatest();
    assert.equal(error, undefined);
  });
  after(() => db?.destroy());

  it("records every migration as applied in the history table", async () => {
    const all = await migrator.getMigrations();
    assert.deepEqual(
      all.map((migration) => migration.name),
      Object.keys(migrations),
    );
    assert.ok(all.every((migration) => migration.executedAt instanceof Date));
    assert.ok(await tableExists(MIGRATION_TABLE));
  });

  it("creates dbo.Doctors with the SQL Server types matching DoctorEntity and the Zod limits", async () => {
    const { rows } = await sql<{ name: string; type: string; length: number | null; precision: number | null; nullable: string }>`
      SELECT COLUMN_NAME AS name, DATA_TYPE AS type, CHARACTER_MAXIMUM_LENGTH AS length,
             DATETIME_PRECISION AS precision, IS_NULLABLE AS nullable
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = N'dbo' AND TABLE_NAME = N'Doctors'
      ORDER BY ORDINAL_POSITION
    `.execute(db);
    const describeColumn = ({ name, type, length, precision, nullable }: (typeof rows)[number]) =>
      `${name} ${type}${length === null ? "" : `(${length})`}${type === "datetime2" ? `(${precision})` : ""}${nullable === "YES" ? " NULL" : ""}`;
    assert.deepEqual(rows.map(describeColumn), [
      "Id uniqueidentifier",
      "FirstName nvarchar(100)",
      "LastName nvarchar(100)",
      "Email nvarchar(254)",
      "Phone nvarchar(16)",
      "Specialization nvarchar(50)",
      "LicenseNumber nvarchar(20)",
      "YearsOfExperience tinyint",
      "IsAcceptingNewPatients bit",
      "InternalNotes nvarchar(1000) NULL",
      "CreatedAt datetime2(3)",
      "UpdatedAt datetime2(3)",
      "RowVersion timestamp", // ROWVERSION is reported under its old name
    ]);
  });

  it("creates the named key, unique, check and default constraints and the search/sort indexes", async () => {
    const { rows: indexes } = await sql<{ name: string; kind: string; isUnique: boolean; columns: string }>`
      SELECT i.name, i.type_desc AS kind, i.is_unique AS isUnique,
             STRING_AGG(c.name, ',') WITHIN GROUP (ORDER BY ic.key_ordinal) AS columns
      FROM sys.indexes i
      JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
      JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
      WHERE i.object_id = OBJECT_ID(N'dbo.Doctors')
      GROUP BY i.name, i.type_desc, i.is_unique
      ORDER BY i.name
    `.execute(db);
    assert.deepEqual(
      indexes.map(({ name, kind, isUnique, columns }) => `${name} ${kind}${isUnique ? " UNIQUE" : ""} (${columns})`),
      [
        "IX_Doctors_CreatedAt NONCLUSTERED (CreatedAt)",
        "IX_Doctors_LastName NONCLUSTERED (LastName)",
        "IX_Doctors_Specialization_LastName NONCLUSTERED (Specialization,LastName)",
        "PK_Doctors CLUSTERED UNIQUE (Id)",
        "UQ_Doctors_Email NONCLUSTERED UNIQUE (Email)",
        "UQ_Doctors_LicenseNumber NONCLUSTERED UNIQUE (LicenseNumber)",
      ],
    );

    const { rows: constraints } = await sql<{ name: string }>`
      SELECT name FROM sys.objects
      WHERE parent_object_id = OBJECT_ID(N'dbo.Doctors') AND type IN ('C', 'D')
      ORDER BY name
    `.execute(db);
    assert.deepEqual(
      constraints.map(({ name }) => name),
      [
        "CK_Doctors_Specialization",
        "CK_Doctors_YearsOfExperience",
        "DF_Doctors_CreatedAt",
        "DF_Doctors_Id",
        "DF_Doctors_IsAcceptingNewPatients",
        "DF_Doctors_UpdatedAt",
      ],
    );
  });

  it("is reversible: every migration rolls back (newest first) and re-applies (up → down → up)", async () => {
    const names = Object.keys(migrations);
    const down = await migrator.migrateTo(NO_MIGRATIONS);
    assert.equal(down.error, undefined);
    assert.deepEqual(
      down.results?.map(({ migrationName, direction, status }) => `${direction} ${migrationName} ${status}`),
      [...names].reverse().map((name) => `Down ${name} Success`),
    );
    for (const table of ALL_TABLES) assert.equal(await tableExists(table), false, `${table} dropped`);
    const afterDown = await migrator.getMigrations();
    assert.equal(afterDown.find((migration) => migration.name === DOCTORS_MIGRATION)?.executedAt, undefined);
    assert.ok(afterDown.every((migration) => migration.executedAt === undefined));

    const up = await migrator.migrateToLatest();
    assert.equal(up.error, undefined);
    assert.deepEqual(
      up.results?.map(({ migrationName, direction, status }) => `${direction} ${migrationName} ${status}`),
      names.map((name) => `Up ${name} Success`),
    );
    for (const table of ALL_TABLES) assert.equal(await tableExists(table), true, `${table} recreated`);
  });

  it("creates the chat tables with case-sensitive ID columns, the direct-room filtered index and cascading keys", async () => {
    const { rows: collations } = await sql<{ name: string; collation: string | null }>`
      SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME) AS name, COLLATION_NAME AS collation
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = N'dbo' AND COLUMN_NAME IN (N'CreatedBy', N'DirectKey', N'UserId', N'SenderId', N'ClientMessageId')
        AND TABLE_NAME LIKE N'Chat%'
      ORDER BY name
    `.execute(db);
    assert.deepEqual(
      collations.map(({ name, collation }) => `${name} ${collation}`),
      [
        "ChatMessages.ClientMessageId Latin1_General_100_BIN2",
        "ChatMessages.SenderId Latin1_General_100_BIN2",
        "ChatRoomMembers.UserId Latin1_General_100_BIN2",
        "ChatRooms.CreatedBy Latin1_General_100_BIN2",
        "ChatRooms.DirectKey Latin1_General_100_BIN2",
      ],
    );

    const { rows: filtered } = await sql<{ name: string; isUnique: boolean; filter: string | null }>`
      SELECT name, is_unique AS isUnique, filter_definition AS filter
      FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.ChatRooms') AND has_filter = 1
    `.execute(db);
    assert.deepEqual(filtered, [{ name: "UX_ChatRooms_DirectKey", isUnique: true, filter: "([DirectKey] IS NOT NULL)" }]);

    const { rows: keys } = await sql<{ name: string; action: string }>`
      SELECT name, delete_referential_action_desc AS action FROM sys.foreign_keys
      WHERE referenced_object_id = OBJECT_ID(N'dbo.ChatRooms') ORDER BY name
    `.execute(db);
    assert.deepEqual(
      keys.map(({ name, action }) => `${name} ${action}`),
      ["FK_ChatMessages_ChatRooms CASCADE", "FK_ChatRoomMembers_ChatRooms CASCADE"],
    );
  });

  it("creates the ticket and idempotency tables: binary-collated keys, CHECK constraints, ExpiresAt indexes", async () => {
    const { rows: keys } = await sql<{ name: string; collation: string | null }>`
      SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME) AS name, COLLATION_NAME AS collation
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = N'dbo' AND COLUMN_NAME IN (N'TokenHash', N'UserId', N'IdempotencyKey')
        AND TABLE_NAME IN (N'RealtimeTickets', N'IdempotencyKeys')
      ORDER BY name
    `.execute(db);
    assert.deepEqual(
      keys.map(({ name, collation }) => `${name} ${collation}`),
      [
        "IdempotencyKeys.IdempotencyKey Latin1_General_100_BIN2",
        "RealtimeTickets.TokenHash Latin1_General_100_BIN2",
        "RealtimeTickets.UserId Latin1_General_100_BIN2",
      ],
    );

    const { rows: objects } = await sql<{ name: string }>`
      SELECT name FROM sys.objects
      WHERE parent_object_id IN (OBJECT_ID(N'dbo.RealtimeTickets'), OBJECT_ID(N'dbo.IdempotencyKeys')) AND type IN ('C', 'D', 'PK')
      UNION ALL
      SELECT name FROM sys.indexes
      WHERE object_id IN (OBJECT_ID(N'dbo.RealtimeTickets'), OBJECT_ID(N'dbo.IdempotencyKeys')) AND is_primary_key = 0 AND name IS NOT NULL
      ORDER BY name
    `.execute(db);
    assert.deepEqual(
      objects.map(({ name }) => name),
      [
        "CK_IdempotencyKeys_Completed",
        "CK_IdempotencyKeys_ExpiresAt",
        "CK_IdempotencyKeys_State",
        "CK_RealtimeTickets_AuthMethod",
        "CK_RealtimeTickets_TokenHash",
        "DF_RealtimeTickets_CreatedAt",
        "IX_IdempotencyKeys_ExpiresAt",
        "IX_RealtimeTickets_ExpiresAt",
        "PK_IdempotencyKeys",
        "PK_RealtimeTickets",
      ],
    );
  });

  it("creates the patient tables: MRN sequence + default, phone index, one login per record, an FK-free audit log", async () => {
    const { rows: sequences } = await sql<{ name: string; start: number }>`
      SELECT name, CAST(start_value AS INT) AS start FROM sys.sequences WHERE name = N'PatientMrnSequence'
    `.execute(db);
    assert.deepEqual(sequences, [{ name: "PatientMrnSequence", start: 1 }]);

    const { rows: defaults } = await sql<{ definition: string }>`
      SELECT definition FROM sys.default_constraints WHERE name = N'DF_Patients_Mrn'
    `.execute(db);
    assert.match(defaults[0]?.definition ?? "", /NEXT VALUE FOR \[dbo\]\.\[PatientMrnSequence\]/i);

    const { rows: indexes } = await sql<{ name: string; isUnique: boolean; filter: string | null }>`
      SELECT name, is_unique AS isUnique, filter_definition AS filter FROM sys.indexes
      WHERE object_id = OBJECT_ID(N'dbo.Patients') AND name LIKE N'_X[_]Patients[_]%' ORDER BY name
    `.execute(db);
    assert.deepEqual(indexes, [
      { name: "IX_Patients_LastName_FirstName", isUnique: false, filter: null },
      { name: "IX_Patients_Phone", isUnique: false, filter: null },
      { name: "UX_Patients_UserId", isUnique: true, filter: "([UserId] IS NOT NULL)" },
    ]);

    const { rows: foreignKeys } = await sql<{ name: string }>`
      SELECT name FROM sys.foreign_keys WHERE parent_object_id = OBJECT_ID(N'dbo.PhiAccessLog')
    `.execute(db);
    assert.deepEqual(foreignKeys, [], "the audit trail must outlive deleted patients");
  });

  it("creates the availability tables: local TIME(0) hours, UTC DATETIME2 time-off, cascading keys, clustered by doctor + start", async () => {
    const { rows: columns } = await sql<{ name: string; type: string; precision: number | null }>`
      SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME) AS name, DATA_TYPE AS type, DATETIME_PRECISION AS precision
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = N'dbo' AND COLUMN_NAME IN (N'StartTime', N'EndTime', N'StartsAt', N'EndsAt')
        AND TABLE_NAME IN (N'DoctorWeeklyHours', N'DoctorTimeOff')
      ORDER BY name
    `.execute(db);
    assert.deepEqual(
      columns.map(({ name, type, precision }) => `${name} ${type}(${precision})`),
      [
        "DoctorTimeOff.EndsAt datetime2(3)",
        "DoctorTimeOff.StartsAt datetime2(3)",
        "DoctorWeeklyHours.EndTime time(0)",
        "DoctorWeeklyHours.StartTime time(0)",
      ],
    );

    const { rows: keys } = await sql<{ name: string; action: string }>`
      SELECT name, delete_referential_action_desc AS action FROM sys.foreign_keys
      WHERE parent_object_id IN (OBJECT_ID(N'dbo.DoctorSchedules'), OBJECT_ID(N'dbo.DoctorWeeklyHours'), OBJECT_ID(N'dbo.DoctorTimeOff'))
      ORDER BY name
    `.execute(db);
    assert.deepEqual(
      keys.map(({ name, action }) => `${name} ${action}`),
      ["FK_DoctorSchedules_Doctors CASCADE", "FK_DoctorTimeOff_Doctors CASCADE", "FK_DoctorWeeklyHours_DoctorSchedules CASCADE"],
    );

    const { rows: checks } = await sql<{ name: string }>`
      SELECT name FROM sys.check_constraints
      WHERE parent_object_id IN (OBJECT_ID(N'dbo.DoctorSchedules'), OBJECT_ID(N'dbo.DoctorWeeklyHours'), OBJECT_ID(N'dbo.DoctorTimeOff'))
      ORDER BY name
    `.execute(db);
    assert.deepEqual(
      checks.map(({ name }) => name),
      ["CK_DoctorSchedules_SlotMinutes", "CK_DoctorTimeOff_Range", "CK_DoctorWeeklyHours_DayOfWeek", "CK_DoctorWeeklyHours_Range"],
    );

    const { rows: clustered } = await sql<{ name: string }>`
      SELECT name FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.DoctorTimeOff') AND type_desc = N'CLUSTERED'
    `.execute(db);
    assert.deepEqual(clustered, [{ name: "IX_DoctorTimeOff_DoctorId_StartsAt" }]);
  });

  it("creates dbo.Appointments: the filtered unique slot index, per-user idempotency keys, cascading keys", async () => {
    const { rows: indexes } = await sql<{ name: string; isUnique: boolean; filter: string | null }>`
      SELECT name, is_unique AS isUnique, filter_definition AS filter FROM sys.indexes
      WHERE object_id = OBJECT_ID(N'dbo.Appointments') AND is_primary_key = 0 AND name IS NOT NULL ORDER BY name
    `.execute(db);
    assert.deepEqual(indexes, [
      { name: "IX_Appointments_DoctorId_StartsAt", isUnique: false, filter: null },
      { name: "IX_Appointments_PatientId_StartsAt", isUnique: false, filter: null },
      { name: "IX_Appointments_StartsAt", isUnique: false, filter: null },
      { name: "UQ_Appointments_CreatedBy_IdempotencyKey", isUnique: true, filter: null },
      { name: "UX_Appointments_DoctorId_StartsAt_Booked", isUnique: true, filter: "([Status]='booked')" },
    ]);

    const { rows: keys } = await sql<{ name: string; action: string }>`
      SELECT name, delete_referential_action_desc AS action FROM sys.foreign_keys
      WHERE parent_object_id = OBJECT_ID(N'dbo.Appointments') ORDER BY name
    `.execute(db);
    assert.deepEqual(
      keys.map(({ name, action }) => `${name} ${action}`),
      ["FK_Appointments_Doctors CASCADE", "FK_Appointments_Patients CASCADE"],
    );

    const { rows: checks } = await sql<{ name: string }>`
      SELECT name FROM sys.check_constraints WHERE parent_object_id = OBJECT_ID(N'dbo.Appointments') ORDER BY name
    `.execute(db);
    assert.deepEqual(
      checks.map(({ name }) => name),
      ["CK_Appointments_Cancelled", "CK_Appointments_Range", "CK_Appointments_Status"],
    );
  });

  it("migrating to latest again is a no-op", async () => {
    const again = await migrator.migrateToLatest();
    assert.equal(again.error, undefined);
    assert.deepEqual(again.results, []);
  });
});
