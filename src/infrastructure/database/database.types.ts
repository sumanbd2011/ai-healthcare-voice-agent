import type { ColumnType, Generated } from "kysely";

/**
 * Kysely table types: what each column looks like in TypeScript when you SELECT, INSERT
 * and UPDATE it. They describe the CURRENT schema (after all migrations); migrations
 * themselves never import this file, because they are frozen history.
 *
 *   Generated<T>            the database fills it (DEFAULT); optional on insert
 *   ColumnType<S, I, U>     different types for Select / Insert / Update
 *   never (as I or U)       the column cannot be written at all
 *
 * Column names are PascalCase, the usual SQL Server / .NET convention. Repositories map
 * rows to the camelCase entities explicitly (the same idea as the DTO mappers).
 */

/** dbo.Doctors, created by migration 2026_12_03_001_create_doctors. Mirrors DoctorEntity. */
export interface DoctorsTable {
  /** UNIQUEIDENTIFIER, DEFAULT NEWSEQUENTIALID(). tedious returns it as an uppercase string. */
  Id: Generated<string>;
  FirstName: string;
  LastName: string;
  /** Stored lowercase (the Zod schema lowercases it). */
  Email: string;
  /** E.164, e.g. +15550100123. */
  Phone: string;
  Specialization: string;
  /** Stored uppercase (the Zod schema uppercases it). */
  LicenseNumber: string;
  YearsOfExperience: number;
  IsAcceptingNewPatients: Generated<boolean>;
  InternalNotes: string | null;
  /** DATETIME2(3) in UTC, DEFAULT SYSUTCDATETIME(). */
  CreatedAt: Generated<Date>;
  UpdatedAt: Generated<Date>;
  /** ROWVERSION: 8 bytes that SQL Server changes on every UPDATE. Read-only for us. */
  RowVersion: ColumnType<Buffer, never, never>;
}

/** Every table Kysely knows about. Add a property per table as migrations create them. */
export interface Database {
  Doctors: DoctorsTable;
}
