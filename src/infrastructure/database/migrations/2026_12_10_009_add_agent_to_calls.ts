import { sql, type Kysely } from "kysely";

/**
 * The voice agent on calls (step 6.6).
 *
 *   dbo.Calls.HandoffReason / HandoffAt   the call was handed to staff (first reason wins; staff are alerted)
 *   dbo.CallTranscriptSegments.AgentTurn  for an AGENT segment: how the reply came about, as JSON
 *                                         (turn kind, outcome, guardrail code, tool names + codes, timings)
 *
 * AgentTurn holds no PHI: tool names and fixed codes only, never arguments or results. It is
 * allowed on agent segments only (CK_…_AgentTurn).
 * Frozen history: never edit after it has run; change the schema with a new migration.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE dbo.Calls ADD
      HandoffReason VARCHAR(32)  NULL,
      HandoffAt     DATETIME2(3) NULL
  `.execute(db);
  await sql`
    ALTER TABLE dbo.Calls ADD CONSTRAINT CK_Calls_Handoff CHECK (
      (HandoffReason IS NULL AND HandoffAt IS NULL) OR
      (HandoffReason IN ('caller-request', 'emergency', 'cannot-help', 'verification-failed', 'limit-reached') AND HandoffAt IS NOT NULL)
    )
  `.execute(db);

  await sql`ALTER TABLE dbo.CallTranscriptSegments ADD AgentTurn NVARCHAR(2000) NULL`.execute(db);
  await sql`
    ALTER TABLE dbo.CallTranscriptSegments ADD CONSTRAINT CK_CallTranscriptSegments_AgentTurn
      CHECK (AgentTurn IS NULL OR (Speaker = 'agent' AND ISJSON(AgentTurn) = 1))
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE dbo.CallTranscriptSegments DROP CONSTRAINT CK_CallTranscriptSegments_AgentTurn`.execute(db);
  await sql`ALTER TABLE dbo.CallTranscriptSegments DROP COLUMN AgentTurn`.execute(db);
  await sql`ALTER TABLE dbo.Calls DROP CONSTRAINT CK_Calls_Handoff`.execute(db);
  await sql`ALTER TABLE dbo.Calls DROP COLUMN HandoffReason, HandoffAt`.execute(db);
}
