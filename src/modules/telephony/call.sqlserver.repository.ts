import { sql, type ExpressionBuilder, type Kysely, type Selectable, type Transaction } from "kysely";

import { runQuery } from "../../infrastructure/database/database-errors.js";
import type { CallsTable, Database } from "../../infrastructure/database/database.types.js";
import { fromRowVersion, isGuid } from "../../infrastructure/database/query-helpers.js";
import { pageOffset, type PageResult } from "../../utils/pagination.js";
import { HANDOFF_REASONS, type HandoffReason } from "../conversation/receptionist/call-session.js";
import { ACTIVE_CALL_STATUSES, applyStatusUpdate, CALL_STATUSES, ENDED_CALL_STATUSES, type CallStatus, type StatusUpdate } from "./call-state.js";
import {
  CALLER_MATCHES,
  type CallDirection,
  type CallEntity,
  type CallerMatch,
  type CallHandoff,
  type CallListQuery,
  type CallRepository,
  type NewInboundCall,
  type StreamEnd,
} from "./call.repository.js";
import { TWILIO_DIRECTIONS } from "./twilio.schemas.js";

const UNIQUE_FIELDS = { UQ_Calls_CallSid: "callSid" } as const;

function oneOf<const T extends string>(allowed: readonly T[], value: string, column: string): T {
  const found = allowed.find((candidate) => candidate === value);
  if (found === undefined) throw new Error(`Unexpected ${column} in database: ${value}`);
  return found;
}

function toCall(row: Selectable<CallsTable>): CallEntity {
  return {
    id: row.Id.toLowerCase(),
    callSid: row.CallSid,
    accountSid: row.AccountSid,
    direction: oneOf<CallDirection>(TWILIO_DIRECTIONS, row.Direction, "Direction"),
    fromNumber: row.FromNumber,
    toNumber: row.ToNumber,
    status: oneOf<CallStatus>(CALL_STATUSES, row.Status, "Status"),
    patientId: row.PatientId?.toLowerCase() ?? null,
    callerMatch: oneOf<CallerMatch>(CALLER_MATCHES, row.CallerMatch, "CallerMatch"),
    startedAt: row.StartedAt.toISOString(),
    answeredAt: row.AnsweredAt?.toISOString() ?? null,
    endedAt: row.EndedAt?.toISOString() ?? null,
    durationSeconds: row.DurationSeconds,
    streamSid: row.StreamSid,
    streamStartedAt: row.StreamStartedAt?.toISOString() ?? null,
    streamEndedAt: row.StreamEndedAt?.toISOString() ?? null,
    mediaFrames: row.MediaFrames,
    mediaBytes: Number(row.MediaBytes),
    handoff:
      row.HandoffReason === null || row.HandoffAt === null
        ? null
        : { reason: oneOf<HandoffReason>(HANDOFF_REASONS, row.HandoffReason, "HandoffReason"), at: row.HandoffAt.toISOString() },
    createdAt: row.CreatedAt.toISOString(),
    updatedAt: row.UpdatedAt.toISOString(),
    version: fromRowVersion(row.RowVersion),
  };
}

/** Locks one call row until COMMIT, so read → state machine → write is atomic per call. */
async function lockCall(trx: Transaction<Database>, callSid: string): Promise<Selectable<CallsTable> | undefined> {
  const result = await sql<Selectable<CallsTable>>`SELECT * FROM dbo.Calls WITH (UPDLOCK, HOLDLOCK) WHERE CallSid = ${callSid}`.execute(trx);
  return result.rows[0];
}

/** SQL Server twin of InMemoryCallRepository (same contract: tests/contracts/call-repository.contract.ts). */
export class SqlServerCallRepository implements CallRepository {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  async upsertInbound(input: NewInboundCall): Promise<{ call: CallEntity; created: boolean }> {
    const at = new Date(input.startedAt);
    return runQuery(
      () =>
        this.db.transaction().execute(async (trx) => {
          // HOLDLOCK on a missing key locks the key range: a parallel retry of the same CallSid waits here.
          const existing = await lockCall(trx, input.callSid);
          if (existing !== undefined) {
            const row = await trx
              .updateTable("Calls")
              .set({ StreamTokenHash: input.streamTokenHash, StreamTokenExpiresAt: new Date(input.streamTokenExpiresAt), UpdatedAt: at })
              .outputAll("inserted")
              .where("CallSid", "=", input.callSid)
              .executeTakeFirstOrThrow();
            return { call: toCall(row), created: false };
          }
          const row = await trx
            .insertInto("Calls")
            .values({
              CallSid: input.callSid,
              AccountSid: input.accountSid,
              Direction: input.direction,
              FromNumber: input.fromNumber,
              ToNumber: input.toNumber,
              Status: input.status,
              PatientId: input.patientId,
              CallerMatch: input.callerMatch,
              StartedAt: at,
              AnsweredAt: input.status === "in-progress" ? at : null,
              StreamTokenHash: input.streamTokenHash,
              StreamTokenExpiresAt: new Date(input.streamTokenExpiresAt),
              CreatedAt: at,
              UpdatedAt: at,
            })
            .outputAll("inserted")
            .executeTakeFirstOrThrow();
          return { call: toCall(row), created: true };
        }),
      UNIQUE_FIELDS,
    );
  }

  async findById(id: string): Promise<CallEntity | undefined> {
    if (!isGuid(id)) return undefined;
    const row = await runQuery(() => this.db.selectFrom("Calls").selectAll().where("Id", "=", id).executeTakeFirst());
    return row === undefined ? undefined : toCall(row);
  }

  async findByCallSid(callSid: string): Promise<CallEntity | undefined> {
    const row = await runQuery(() => this.db.selectFrom("Calls").selectAll().where("CallSid", "=", callSid).executeTakeFirst());
    return row === undefined ? undefined : toCall(row);
  }

  async applyStatus(callSid: string, update: StatusUpdate): Promise<{ call: CallEntity; changed: boolean } | undefined> {
    return runQuery(() =>
      this.db.transaction().execute(async (trx) => {
        const row = await lockCall(trx, callSid);
        if (row === undefined) return undefined;
        const current = toCall(row);
        const next = applyStatusUpdate(current, update);
        if (next === null) return { call: current, changed: false };
        const saved = await trx
          .updateTable("Calls")
          .set({
            Status: next.status,
            AnsweredAt: next.answeredAt === null ? null : new Date(next.answeredAt),
            EndedAt: next.endedAt === null ? null : new Date(next.endedAt),
            DurationSeconds: next.durationSeconds,
            UpdatedAt: new Date(update.at),
          })
          .outputAll("inserted")
          .where("CallSid", "=", callSid)
          .executeTakeFirstOrThrow();
        return { call: toCall(saved), changed: true };
      }),
    );
  }

  /** Single use in ONE statement: only a matching, unexpired hash is cleared (and the call returned). */
  async consumeStreamToken(callSid: string, tokenHash: string, now: string): Promise<CallEntity | undefined> {
    const at = new Date(now);
    const row = await runQuery(() =>
      this.db
        .updateTable("Calls")
        .set({ StreamTokenHash: null, StreamTokenExpiresAt: null, UpdatedAt: at })
        .outputAll("inserted")
        .where("CallSid", "=", callSid)
        .where("StreamTokenHash", "=", tokenHash)
        .where("StreamTokenExpiresAt", ">", at)
        .executeTakeFirst(),
    );
    return row === undefined ? undefined : toCall(row);
  }

  async recordStreamStart(callSid: string, streamSid: string, at: string): Promise<CallEntity | undefined> {
    const row = await runQuery(() =>
      this.db
        .updateTable("Calls")
        .set({ StreamSid: streamSid, StreamStartedAt: new Date(at), UpdatedAt: new Date(at) })
        .outputAll("inserted")
        .where("CallSid", "=", callSid)
        .executeTakeFirst(),
    );
    return row === undefined ? undefined : toCall(row);
  }

  async recordStreamEnd(callSid: string, end: StreamEnd): Promise<CallEntity | undefined> {
    const row = await runQuery(() =>
      this.db
        .updateTable("Calls")
        .set({ StreamEndedAt: new Date(end.at), MediaFrames: end.mediaFrames, MediaBytes: end.mediaBytes, UpdatedAt: new Date(end.at) })
        .outputAll("inserted")
        .where("CallSid", "=", callSid)
        .executeTakeFirst(),
    );
    return row === undefined ? undefined : toCall(row);
  }

  async recordHandoff(id: string, handoff: CallHandoff): Promise<CallEntity | undefined> {
    if (!isGuid(id)) return undefined;
    // First reason wins: only a call without a handoff is updated; otherwise it is returned as it is.
    const row = await runQuery(() =>
      this.db
        .updateTable("Calls")
        .set({ HandoffReason: handoff.reason, HandoffAt: new Date(handoff.at), UpdatedAt: new Date(handoff.at) })
        .outputAll("inserted")
        .where("Id", "=", id)
        .where("HandoffReason", "is", null)
        .executeTakeFirst(),
    );
    return row === undefined ? this.findById(id) : toCall(row);
  }

  async findPage(query: CallListQuery): Promise<PageResult<CallEntity>> {
    if (query.patientId !== undefined && !isGuid(query.patientId)) return { items: [], totalRecords: 0 };
    const filter = (eb: ExpressionBuilder<Database, "Calls">) => {
      const conditions = [];
      if (query.state === "active") conditions.push(eb("Status", "in", [...ACTIVE_CALL_STATUSES]));
      if (query.state === "ended") conditions.push(eb("Status", "in", [...ENDED_CALL_STATUSES]));
      if (query.status !== undefined) conditions.push(eb("Status", "=", query.status));
      if (query.patientId !== undefined) conditions.push(eb("PatientId", "=", query.patientId));
      if (query.startedFrom !== undefined) conditions.push(eb("StartedAt", ">=", new Date(query.startedFrom)));
      if (query.startedTo !== undefined) conditions.push(eb("StartedAt", "<", new Date(query.startedTo)));
      return eb.and(conditions);
    };
    const [rows, count] = await runQuery(() =>
      Promise.all([
        this.db
          .selectFrom("Calls")
          .selectAll()
          .where(filter)
          .orderBy("StartedAt", query.sortOrder)
          .orderBy("Id", query.sortOrder)
          .offset(pageOffset(query))
          .fetch(query.pageSize)
          .execute(),
        this.db.selectFrom("Calls").select((eb) => eb.fn.countAll<number>().as("total")).where(filter).executeTakeFirstOrThrow(),
      ]),
    );
    return { items: rows.map(toCall), totalRecords: Number(count.total) };
  }
}
