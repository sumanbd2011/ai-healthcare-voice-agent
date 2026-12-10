import { z } from "zod";

import { TURN_OUTCOMES } from "../../conversation/conversation-engine.js";
import { AGENT_TURN_KINDS } from "../../conversation/receptionist/call-agent.js";
import { HANDOFF_REASONS } from "../../conversation/receptionist/call-session.js";

/** Most tool calls recorded per agent turn (4 rounds × a few parallel calls fits easily). */
export const AGENT_TURN_MAX_TOOLS = 16;

/**
 * How one agent reply came about (step 6.6), kept with the agent's transcript segment: the turn
 * kind, the model's outcome, a guardrail code, the tools it ran and the timings. No PHI: tool NAMES
 * and fixed codes only, never arguments or results. Stored as JSON (CallTranscriptSegments.AgentTurn).
 */
export const agentTurnSchema = z
  .object({
    kind: z.enum(AGENT_TURN_KINDS).describe("model = the model answered; emergency / limit / held = a fixed reply (the model was not asked)"),
    greeting: z.boolean().describe("The agent's first words when the call was answered"),
    outcome: z.enum(TURN_OUTCOMES).nullable().describe("The model's outcome (null for a fixed reply)"),
    guardrail: z.string().max(40).nullable().describe("The output guard's code when it blocked a sentence, e.g. medical-advice"),
    tools: z
      .array(
        z.object({
          name: z.string().max(64),
          ok: z.boolean(),
          code: z.string().max(64).nullable().describe("A refusal or failure code, e.g. not_verified"),
        }),
      )
      .max(AGENT_TURN_MAX_TOOLS)
      .describe("Tools the agent ran this turn, in order"),
    firstTextMs: z.int().nullable().describe("From the caller's words to the first complete sentence"),
    totalMs: z.int(),
    handoff: z.enum(HANDOFF_REASONS).nullable().describe("The call was handed to staff during this turn"),
  })
  .meta({ id: "AgentTurn" });

export type AgentTurnRecord = z.output<typeof agentTurnSchema>;

/** The stored JSON back to a record; anything unreadable is dropped (null), never thrown. */
export function parseAgentTurn(json: string | null): AgentTurnRecord | null {
  if (json === null) return null;
  try {
    const parsed = agentTurnSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
