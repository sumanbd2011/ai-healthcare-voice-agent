import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { sql, type Insertable, type Kysely } from "kysely";

import { integrationSkip, loadIntegrationConfig } from "../helpers/integration.js";

process.env["LOG_LEVEL"] = "error";
const { createDatabase } = await import("../../src/infrastructure/database/database.js");
const { createMigrator } = await import("../../src/infrastructure/database/migrator.js");
type Database = import("../../src/infrastructure/database/database.types.js").Database;
type DoctorsTable = import("../../src/infrastructure/database/database.types.js").DoctorsTable;

/** SQL Server error numbers the constraints raise. */
const SQL_ERROR = { UNIQUE_VIOLATION: 2627, CHECK_VIOLATION: 547, NULL_VIOLATION: 515, TRUNCATION: [2628, 8152] } as const;

let counter = 0;
/** Fictional doctor with unique email and licence number per call. */
function newDoctor(overrides: Partial<Insertable<DoctorsTable>> = {}): Insertable<DoctorsTable> {
  counter += 1;
  return {
    FirstName: "Ana",
    LastName: "Rivera",
    Email: `ana.rivera.${counter}@clinic.example`,
    Phone: "+15550100123",
    Specialization: "cardiology",
    LicenseNumber: `MD-${String(counter).padStart(5, "0")}`,
    YearsOfExperience: 12,
    InternalNotes: null,
    ...overrides,
  };
}

/** Asserts that `promise` was rejected by SQL Server with one of the given error numbers (and constraint, if given). */
async function assertSqlError(promise: Promise<unknown>, numbers: number | readonly number[], constraint?: string): Promise<void> {
  const expected = typeof numbers === "number" ? [numbers] : numbers;
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof Error && "number" in error, "expected a SQL Server RequestError");
    assert.ok(expected.includes(error.number as number), `SQL error ${String(error.number)}, expected ${expected.join("/")}`);
    if (constraint) assert.match(error.message, new RegExp(constraint));
    return true;
  });
}

describe("dbo.Doctors constraints (VoiceAgentTest)", { skip: integrationSkip }, () => {
  let db: Kysely<Database>;

  before(async () => {
    db = createDatabase(loadIntegrationConfig().settings);
    const { error } = await createMigrator(db).migrateToLatest();
    assert.equal(error, undefined);
  });
  beforeEach(async () => {
    await db.deleteFrom("Doctors").execute();
  });
  after(async () => {
    if (!db) return;
    await db.deleteFrom("Doctors").execute();
    await db.destroy();
  });

  it("fills the defaults: sequential GUID id, UTC timestamps, accepting patients, an 8-byte ROWVERSION", async () => {
    const before = Date.now();
    const inserted = await db
      .insertInto("Doctors")
      .values(newDoctor())
      .output(["inserted.Id", "inserted.CreatedAt", "inserted.UpdatedAt", "inserted.IsAcceptingNewPatients", "inserted.RowVersion"])
      .executeTakeFirstOrThrow();

    assert.match(inserted.Id, /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/);
    assert.equal(inserted.IsAcceptingNewPatients, true);
    assert.ok(inserted.CreatedAt instanceof Date);
    // SYSUTCDATETIME() on the same machine: within a few seconds of Node's clock, in UTC.
    assert.ok(Math.abs(inserted.CreatedAt.getTime() - before) < 5_000, "CreatedAt is current UTC time");
    assert.equal(inserted.UpdatedAt.getTime(), inserted.CreatedAt.getTime());
    assert.equal(inserted.RowVersion.length, 8);
  });

  it("rejects a duplicate email at the database level, even in different letter case", async () => {
    await db.insertInto("Doctors").values(newDoctor({ Email: "dup@clinic.example" })).execute();
    await assertSqlError(
      db.insertInto("Doctors").values(newDoctor({ Email: "dup@clinic.example" })).execute(),
      SQL_ERROR.UNIQUE_VIOLATION,
      "UQ_Doctors_Email",
    );
    // The default collation (…_CI_AS) is case-insensitive, so this is a duplicate too.
    await assertSqlError(
      db.insertInto("Doctors").values(newDoctor({ Email: "DUP@clinic.example" })).execute(),
      SQL_ERROR.UNIQUE_VIOLATION,
      "UQ_Doctors_Email",
    );
  });

  it("rejects a duplicate licence number", async () => {
    await db.insertInto("Doctors").values(newDoctor({ LicenseNumber: "MD-48213" })).execute();
    await assertSqlError(
      db.insertInto("Doctors").values(newDoctor({ LicenseNumber: "MD-48213" })).execute(),
      SQL_ERROR.UNIQUE_VIOLATION,
      "UQ_Doctors_LicenseNumber",
    );
  });

  it("CHECK constraints reject unknown specializations and impossible experience", async () => {
    await assertSqlError(
      db.insertInto("Doctors").values(newDoctor({ Specialization: "astrology" })).execute(),
      SQL_ERROR.CHECK_VIOLATION,
      "CK_Doctors_Specialization",
    );
    await assertSqlError(
      db.insertInto("Doctors").values(newDoctor({ YearsOfExperience: 71 })).execute(),
      SQL_ERROR.CHECK_VIOLATION,
      "CK_Doctors_YearsOfExperience",
    );
  });

  it("enforces NOT NULL and the Zod length limits", async () => {
    await assertSqlError(
      sql`INSERT INTO dbo.Doctors (FirstName, LastName, Email, Phone, Specialization, LicenseNumber, YearsOfExperience)
          VALUES (${"Ana"}, ${null}, ${"x@clinic.example"}, ${"+15550100123"}, ${"cardiology"}, ${"MD-11111"}, ${1})`.execute(db),
      SQL_ERROR.NULL_VIOLATION,
    );
    await assertSqlError(db.insertInto("Doctors").values(newDoctor({ FirstName: "x".repeat(101) })).execute(), SQL_ERROR.TRUNCATION);
    await db.insertInto("Doctors").values(newDoctor({ FirstName: "x".repeat(100) })).execute(); // exactly the limit is fine
  });

  it("ROWVERSION changes on every update (the basis for optimistic concurrency)", async () => {
    const { Id } = await db.insertInto("Doctors").values(newDoctor()).output("inserted.Id").executeTakeFirstOrThrow();
    const read = () => db.selectFrom("Doctors").select("RowVersion").where("Id", "=", Id).executeTakeFirstOrThrow();
    const first = (await read()).RowVersion;
    await db.updateTable("Doctors").set({ YearsOfExperience: 13 }).where("Id", "=", Id).execute();
    const second = (await read()).RowVersion;
    assert.equal(first.length, 8);
    assert.notDeepEqual(second, first);
  });

  it("parameters keep hostile input as plain data (no SQL injection)", async () => {
    const hostile = "Robert'); DROP TABLE dbo.Doctors;--";
    const query = db.selectFrom("Doctors").select("Id").where("LastName", "=", hostile);
    const compiled = query.compile();
    assert.equal(compiled.sql, 'select "Id" from "Doctors" where "LastName" = @1');
    assert.deepEqual(compiled.parameters, [hostile], "the value travels separately from the SQL text");

    await db.insertInto("Doctors").values(newDoctor({ LastName: hostile })).execute();
    const found = await query.execute();
    assert.equal(found.length, 1, "stored and matched literally");
    const { rows } = await sql<{ id: number | null }>`SELECT OBJECT_ID(N'dbo.Doctors', N'U') AS id`.execute(db);
    assert.notEqual(rows[0]?.id, null, "the table is still there");
  });
});
