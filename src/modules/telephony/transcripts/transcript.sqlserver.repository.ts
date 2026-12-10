import { sql, type Kysely, type Selectable } from "kysely";

import { runQuery } from "../../../infrastructure/database/database-errors.js";
import type { CallTranscriptSegmentsTable, Database, TranscriptAccessLogTable } from "../../../infrastructure/database/database.types.js";
import { isGuid, topLimit } from "../../../infrastructure/database/query-helpers.js";
import { parseAgentTurn } from "./agent-turn.js";
import {
  TRANSCRIPT_SPEAKERS,
  type NewTranscriptSegment,
  type TranscriptAccessEntry,
  type TranscriptRepository,
  type TranscriptRepositoryOptions,
  type TranscriptSegmentEntity,
  type TranscriptSpeaker,
} from "./transcript.repository.js";

function toSpeaker(value: string): TranscriptSpeaker {
  const found = TRANSCRIPT_SPEAKERS.find((speaker) => speaker === value);
  if (found === undefined) throw new Error(`Unexpected Speaker in database: ${value}`);
  return found;
}

function toSegment(row: Selectable<CallTranscriptSegmentsTable>): TranscriptSegmentEntity {
  return {
    id: row.Id.toLowerCase(),
    callId: row.CallId.toLowerCase(),
    sequence: row.Sequence,
    speaker: toSpeaker(row.Speaker),
    text: row.Text,
    startMs: row.StartMs,
    endMs: row.EndMs,
    // REAL is single precision: 0.95 comes back as 0.949999988.
    confidence: row.Confidence === null ? null : Math.round(row.Confidence * 1000) / 1000,
    redactions: row.Redactions,
    agentTurn: parseAgentTurn(row.AgentTurn),
    createdAt: row.CreatedAt.toISOString(),
  };
}

function toAccess(row: Selectable<TranscriptAccessLogTable>): TranscriptAccessEntry {
  return {
    callId: row.CallId.toLowerCase(),
    actorId: row.ActorId,
    actorRoles: row.ActorRoles === "" ? [] : row.ActorRoles.split(","),
    requestId: row.RequestId,
    accessedAt: row.AccessedAt.toISOString(),
  };
}

/** SQL Server twin of InMemoryTranscriptRepository (same contract: tests/contracts/transcript-repository.contract.ts). */
export class SqlServerTranscriptRepository implements TranscriptRepository {
  private readonly db: Kysely<Database>;
  private readonly retentionMs: number;
  private readonly now: () => number;

  constructor(db: Kysely<Database>, options: TranscriptRepositoryOptions) {
    this.db = db;
    this.retentionMs = options.retentionMs;
    this.now = options.now ?? Date.now;
  }

  async append(input: NewTranscriptSegment): Promise<TranscriptSegmentEntity | undefined> {
    if (!isGuid(input.callId)) return undefined;
    return runQuery(() =>
      this.db.transaction().execute(async (trx) => {
        // The call row lock makes this call's appends take turns, so MAX + 1 never repeats a number.
        const call = await sql<{ Id: string }>`SELECT Id FROM dbo.Calls WITH (UPDLOCK, HOLDLOCK) WHERE Id = ${input.callId}`.execute(trx);
        if (call.rows[0] === undefined) return undefined;
        const last = await trx
          .selectFrom("CallTranscriptSegments")
          .select((eb) => eb.fn.max("Sequence").as("LastSequence"))
          .where("CallId", "=", input.callId)
          .executeTakeFirst();
        const row = await trx
          .insertInto("CallTranscriptSegments")
          .values({
            CallId: input.callId,
            Sequence: (last?.LastSequence ?? 0) + 1,
            Speaker: input.speaker,
            Text: input.text,
            StartMs: input.startMs,
            EndMs: input.endMs,
            Confidence: input.confidence,
            Redactions: input.redactions,
            AgentTurn: input.agentTurn === undefined || input.agentTurn === null ? null : JSON.stringify(input.agentTurn),
            CreatedAt: new Date(input.createdAt),
          })
          .outputAll("inserted")
          .executeTakeFirstOrThrow();
        return toSegment(row);
      }),
    );
  }

  async findAfter(callId: string, afterSequence: number, limit: number): Promise<TranscriptSegmentEntity[]> {
    if (!isGuid(callId)) return [];
    const top = topLimit(limit);
    const rows = await runQuery(() =>
      this.db
        .selectFrom("CallTranscriptSegments")
        .selectAll()
        .where("CallId", "=", callId)
        .where("Sequence", ">", afterSequence)
        .orderBy("Sequence", "asc")
        .top(top)
        .execute(),
    );
    return rows.map(toSegment);
  }

  async deleteExpired(limit: number): Promise<number> {
    const top = topLimit(limit);
    const result = await runQuery(() =>
      this.db
        .deleteFrom("CallTranscriptSegments")
        .top(top)
        .where("CreatedAt", "<", new Date(this.now() - this.retentionMs))
        .executeTakeFirst(),
    );
    return Number(result.numDeletedRows);
  }

  async logAccess(entry: TranscriptAccessEntry): Promise<void> {
    await runQuery(() =>
      this.db
        .insertInto("TranscriptAccessLog")
        .values({
          CallId: entry.callId,
          ActorId: entry.actorId,
          ActorRoles: entry.actorRoles.join(","),
          RequestId: entry.requestId,
          AccessedAt: new Date(entry.accessedAt),
        })
        .execute(),
    );
  }

  async findAccess(callId: string): Promise<TranscriptAccessEntry[]> {
    if (!isGuid(callId)) return [];
    const rows = await runQuery(() =>
      this.db.selectFrom("TranscriptAccessLog").selectAll().where("CallId", "=", callId).orderBy("AccessedAt", "asc").orderBy("Id", "asc").execute(),
    );
    return rows.map(toAccess);
  }
}
