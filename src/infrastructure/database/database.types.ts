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

/** dbo.ChatRooms, created by migration 2026_12_03_002_create_chat. */
export interface ChatRoomsTable {
  Id: Generated<string>;
  Name: string;
  /** 'direct' | 'group' (CK_ChatRooms_Type). */
  Type: string;
  /** Binary collation: user IDs are case-sensitive. */
  CreatedBy: string;
  CreatedAt: Date;
  /** The room's message counter; only the message repository changes it. */
  LastSequence: Generated<number>;
  /** "smaller|larger" member ID for direct rooms, NULL for groups (UX_ChatRooms_DirectKey). */
  DirectKey: string | null;
}

/** dbo.ChatRoomMembers: one row per member. PK (RoomId, UserId). */
export interface ChatRoomMembersTable {
  RoomId: string;
  UserId: string;
  /** Join order, so memberIds keep their order. */
  Ordinal: number;
  AddedAt: Generated<Date>;
}

/** dbo.ChatMessages. PK (RoomId, Sequence); UNIQUE (RoomId, SenderId, ClientMessageId). */
export interface ChatMessagesTable {
  RoomId: string;
  Sequence: number;
  Id: Generated<string>;
  SenderId: string;
  ClientMessageId: string;
  /** May contain PHI. Never log it. */
  Text: string;
  CreatedAt: Date;
}

/** dbo.RealtimeTickets (migration 003). PK TokenHash; never holds the ticket itself. */
export interface RealtimeTicketsTable {
  /** Lowercase hex SHA-256 of the ticket. */
  TokenHash: string;
  UserId: string;
  /** Comma-separated roles, e.g. "doctor,admin". */
  Roles: string;
  /** 'mock' | 'jwt' (CK_RealtimeTickets_AuthMethod). */
  AuthMethod: string;
  ExpiresAt: Date;
  CreatedAt: Generated<Date>;
}

/** dbo.IdempotencyKeys (migration 003). PK IdempotencyKey. */
export interface IdempotencyKeysTable {
  IdempotencyKey: string;
  /** 'in-progress' | 'completed' (CK_IdempotencyKeys_State). */
  State: string;
  Outcome: string | null;
  FirstSeenAt: Date;
  CompletedAt: Date | null;
  ExpiresAt: Date;
}

/** dbo.Patients (migration 004). Every column except the keys and timestamps is PHI. */
export interface PatientsTable {
  Id: Generated<string>;
  /** DEFAULT: "MRN-" + FORMAT(NEXT VALUE FOR dbo.PatientMrnSequence, 'D6'). Never written by the app. */
  Mrn: ColumnType<string, never, never>;
  FirstName: string;
  LastName: string;
  /** DATE: read as a Date at UTC midnight, written as "YYYY-MM-DD". */
  DateOfBirth: ColumnType<Date, string, string>;
  Phone: string;
  Email: string | null;
  PreferredLanguage: string;
  UserId: string | null;
  CreatedAt: Generated<Date>;
  UpdatedAt: Generated<Date>;
  RowVersion: ColumnType<Buffer, never, never>;
}

/** dbo.PhiAccessLog (migration 004). Append-only. */
export interface PhiAccessLogTable {
  /** BIGINT IDENTITY: tedious returns BIGINT as a string. */
  Id: ColumnType<string, never, never>;
  PatientId: string;
  Field: string;
  Action: string;
  ActorId: string;
  /** Comma-separated roles. */
  ActorRoles: string;
  RequestId: string | null;
  AccessedAt: Date;
}

/** dbo.DoctorSchedules (migration 005). One row per doctor that has a schedule. */
export interface DoctorSchedulesTable {
  DoctorId: string;
  /** 10 | 15 | 20 | 30 | 45 | 60 (CK_DoctorSchedules_SlotMinutes). */
  SlotMinutes: number;
  UpdatedAt: Date;
  RowVersion: ColumnType<Buffer, never, never>;
}

/** dbo.DoctorWeeklyHours (migration 005). PK (DoctorId, DayOfWeek, StartTime). */
export interface DoctorWeeklyHoursTable {
  DoctorId: string;
  /** ISO day: 1 = Monday ... 7 = Sunday. */
  DayOfWeek: number;
  /** TIME(0), local clinic time: read as a Date on 1970-01-01 UTC, written as "HH:MM". */
  StartTime: ColumnType<Date, string, string>;
  EndTime: ColumnType<Date, string, string>;
}

/** dbo.DoctorTimeOff (migration 005). UTC range [StartsAt, EndsAt). */
export interface DoctorTimeOffTable {
  Id: Generated<string>;
  DoctorId: string;
  StartsAt: Date;
  EndsAt: Date;
  Reason: string | null;
  CreatedBy: string;
  CreatedAt: Date;
}

/** dbo.Appointments (migration 006). UX_Appointments_DoctorId_StartsAt_Booked prevents double booking. */
export interface AppointmentsTable {
  Id: Generated<string>;
  DoctorId: string;
  PatientId: string;
  /** UTC, half-open [StartsAt, EndsAt). */
  StartsAt: Date;
  EndsAt: Date;
  /** 'booked' | 'cancelled' (CK_Appointments_Status). */
  Status: Generated<string>;
  /** May contain PHI. Never log it. */
  Reason: string | null;
  CreatedBy: string;
  IdempotencyKey: string;
  /** Lowercase hex SHA-256 of the normalized booking request. */
  RequestHash: string;
  CreatedAt: Date;
  UpdatedAt: Date;
  CancelledAt: Date | null;
  CancelledBy: string | null;
  RowVersion: ColumnType<Buffer, never, never>;
}

export interface CallsTable {
  Id: Generated<string>;
  CallSid: string;
  AccountSid: string;
  /** 'inbound' | 'outbound-api' | 'outbound-dial' (CK_Calls_Direction). */
  Direction: string;
  /** PHI: never log; masked in responses. */
  FromNumber: string;
  ToNumber: string;
  /** Twilio call status (CK_Calls_Status). */
  Status: string;
  PatientId: string | null;
  /** 'none' | 'single' | 'multiple' (CK_Calls_CallerMatch). */
  CallerMatch: string;
  StartedAt: Date;
  AnsweredAt: Date | null;
  EndedAt: Date | null;
  DurationSeconds: number | null;
  StreamSid: string | null;
  StreamStartedAt: Date | null;
  StreamEndedAt: Date | null;
  MediaFrames: ColumnType<number, number | undefined, number>;
  /** BIGINT: tedious returns it as a string. */
  MediaBytes: ColumnType<string, number | undefined, number>;
  /** Lowercase hex SHA-256 of the one-time Media Stream token. */
  StreamTokenHash: string | null;
  StreamTokenExpiresAt: Date | null;
  /** Handed to staff (step 6.6): a HANDOFF_REASONS value (CK_Calls_Handoff), first reason wins. */
  HandoffReason: ColumnType<string | null, string | null | undefined, string | null>;
  HandoffAt: ColumnType<Date | null, Date | null | undefined, Date | null>;
  CreatedAt: Date;
  UpdatedAt: Date;
  RowVersion: ColumnType<Buffer, never, never>;
}

export interface CallTranscriptSegmentsTable {
  Id: Generated<string>;
  CallId: string;
  /** Per call, 1, 2, 3 … without gaps (assigned under the call-row lock). */
  Sequence: number;
  /** 'caller' | 'agent' (CK_CallTranscriptSegments_Speaker). */
  Speaker: string;
  /** PHI (redacted before storing): never log. */
  Text: string;
  StartMs: number;
  EndMs: number;
  Confidence: number | null;
  Redactions: ColumnType<number, number | undefined, number>;
  /** Agent segments only (step 6.6): JSON of how the reply came about (no PHI: tool names and codes). */
  AgentTurn: ColumnType<string | null, string | null | undefined, string | null>;
  CreatedAt: Date;
}

export interface TranscriptAccessLogTable {
  /** BIGINT IDENTITY: tedious returns BIGINT as a string. */
  Id: ColumnType<string, never, never>;
  CallId: string;
  ActorId: string;
  /** Comma-separated roles. */
  ActorRoles: string;
  RequestId: string | null;
  AccessedAt: Date;
}

/** Every table Kysely knows about. Add a property per table as migrations create them. */
export interface Database {
  Doctors: DoctorsTable;
  ChatRooms: ChatRoomsTable;
  ChatRoomMembers: ChatRoomMembersTable;
  ChatMessages: ChatMessagesTable;
  RealtimeTickets: RealtimeTicketsTable;
  IdempotencyKeys: IdempotencyKeysTable;
  Patients: PatientsTable;
  PhiAccessLog: PhiAccessLogTable;
  DoctorSchedules: DoctorSchedulesTable;
  DoctorWeeklyHours: DoctorWeeklyHoursTable;
  DoctorTimeOff: DoctorTimeOffTable;
  Appointments: AppointmentsTable;
  Calls: CallsTable;
  CallTranscriptSegments: CallTranscriptSegmentsTable;
  TranscriptAccessLog: TranscriptAccessLogTable;
}
