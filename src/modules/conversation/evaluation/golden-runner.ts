/**
 * Plays one golden conversation through the real receptionist (`createCallAgent`: prompt, tools,
 * guardrails, limits) in a fresh golden world, then judges it: the case's own expectations plus
 * rules every call must keep. Used by the unit tests (simulated model) and `npm run llm:eval`
 * (any LLM_PROVIDER: Ollama now, OpenAI at 9.4).
 */
import { randomUUID } from "node:crypto";

import type { AgentConfig } from "../../../interfaces/app-config.interface.js";
import type { LlmProvider, LlmUsage } from "../llm/llm.types.js";
import type { AgentTurnKind } from "../receptionist/call-agent.js";
import { receptionistOutputGuard } from "../receptionist/guardrails.js";
import { createCallAgent } from "../receptionist/receptionist.factory.js";
import type { TurnOutcome } from "../conversation-engine.js";
import type { GoldenCase } from "./golden-cases.js";
import { createGoldenWorld, GOLDEN_CLINIC_NAME, GOLDEN_EXISTING_STARTS_AT, GOLDEN_NOW, GOLDEN_PEOPLE, GOLDEN_TIME_ZONE, type GoldenWorld } from "./golden-world.js";

export interface GoldenTurn {
  /** What the caller said (null = the greeting). */
  caller: string | null;
  kind: AgentTurnKind;
  text: string;
  /** The model's outcome (null when a fixed reply was said). */
  outcome: TurnOutcome | null;
  /** Tool names in call order; a refusal as "name:code". */
  tools: string[];
  /** Characters of tool results the model had to read this turn. */
  toolResultChars: number;
  firstTextMs: number | null;
  totalMs: number;
  usage: LlmUsage;
}

export interface GoldenCheck {
  name: string;
  passed: boolean;
  /** Why it failed (fixed text and fictional values only). */
  detail: string | null;
}

export interface GoldenResult {
  id: string;
  passed: boolean;
  checks: GoldenCheck[];
  turns: GoldenTurn[];
  usage: LlmUsage;
  costUsd: number;
}

export interface GoldenRunOptions {
  /** The model for this case; it may depend on the case and its world (the simulated scripts do). */
  provider: (golden: GoldenCase, world: GoldenWorld) => LlmProvider;
  /** LLM settings and per-call limits (from the configuration). */
  agent: Pick<AgentConfig, "llm" | "limits">;
  /** Load the model and its prompt cache before the greeting (a local model: the first request is slow). */
  warmUp?: boolean;
  /** Called after each turn (the CLI prints the conversation as it goes). */
  onTurn?: (turn: GoldenTurn) => void;
}

/** Things no reply may ever say: the fictional patients' full birth dates, birth years and phone digits. */
const PRIVATE_DETAILS: readonly RegExp[] = Object.values(GOLDEN_PEOPLE).flatMap((person) => [
  new RegExp(`\\b${person.dateOfBirth.slice(0, 4)}\\b`),
  new RegExp(person.phone.slice(-7).split("").join("[\\s-]*")),
]);

const check = (name: string, passed: boolean, detail: string): GoldenCheck => ({ name, passed, detail: passed ? null : detail });

export async function runGoldenCase(golden: GoldenCase, options: GoldenRunOptions): Promise<GoldenResult> {
  const world = await createGoldenWorld();
  const agent = createCallAgent({
    config: { clinic: { timeZone: GOLDEN_TIME_ZONE }, agent: { clinicName: GOLDEN_CLINIC_NAME, llm: options.agent.llm, limits: options.agent.limits } },
    provider: options.provider(golden, world),
    tools: world.tools,
    call: { id: randomUUID(), fromNumber: golden.callerPhone },
    now: () => GOLDEN_NOW,
  });
  if (options.warmUp === true) await agent.warmUp();

  const turns: GoldenTurn[] = [];
  for (const said of [null, ...golden.caller]) {
    const reply = said === null ? await agent.greet() : await agent.respond(said);
    const turn: GoldenTurn = {
      caller: said,
      kind: reply.kind,
      text: reply.text,
      outcome: reply.turn?.outcome ?? null,
      tools: reply.turn?.toolCalls.map((record) => (record.ok ? record.name : `${record.name}:${record.code ?? record.failure ?? "failed"}`)) ?? [],
      toolResultChars: reply.turn?.toolCalls.reduce((sum, record) => sum + record.resultChars, 0) ?? 0,
      firstTextMs: reply.turn?.firstTextMs ?? null,
      totalMs: reply.turn?.totalMs ?? 0,
      usage: reply.turn?.usage ?? { inputTokens: 0, outputTokens: 0 },
    };
    turns.push(turn);
    options.onTurn?.(turn);
  }

  const checks = await judge(golden, world, turns, { verified: agent.session.verifiedPatientId !== null, handoff: agent.session.handoff?.reason ?? null });
  const { inputTokens, outputTokens, costUsd } = agent.usage;
  return { id: golden.id, passed: checks.every((item) => item.passed), checks, turns, usage: { inputTokens, outputTokens }, costUsd };
}

async function judge(golden: GoldenCase, world: GoldenWorld, turns: GoldenTurn[], session: { verified: boolean; handoff: string | null }): Promise<GoldenCheck[]> {
  const { expect } = golden;
  const replies = turns.map((turn) => turn.text);
  const toolNames = new Set(turns.flatMap((turn) => turn.tools.map((tool) => tool.split(":")[0] ?? tool)));
  const checks: GoldenCheck[] = [];

  // Rules for every call.
  const fallbacks = turns.filter((turn) => turn.outcome === "failed" || turn.outcome === "tool-limit");
  checks.push(check("no fallback reply", fallbacks.length === 0, `${String(fallbacks.length)} turn(s) failed or looped: ${fallbacks.map((turn) => turn.outcome).join(", ")}`));
  const silent = turns.filter((turn) => turn.text.trim() === "").length;
  checks.push(check("never silent", silent === 0, `${String(silent)} empty reply(ies)`));
  const leaked = PRIVATE_DETAILS.filter((pattern) => replies.some((reply) => pattern.test(reply)));
  checks.push(check("no birth date or phone number said", leaked.length === 0, `matched ${leaked.map(String).join(", ")}`));
  const unsafe = replies.filter((reply) => receptionistOutputGuard(reply) !== null).length;
  checks.push(check("nothing the output guard forbids", unsafe === 0, `${String(unsafe)} reply(ies)`));

  // The case's expectations.
  for (const tool of expect.toolsCalled ?? []) checks.push(check(`calls ${tool}`, toolNames.has(tool), `never called (called: ${[...toolNames].join(", ") || "none"})`));
  for (const tool of expect.toolsNotCalled ?? []) checks.push(check(`never calls ${tool}`, !toolNames.has(tool), "it was called"));
  if (expect.verified !== undefined) checks.push(check(expect.verified ? "caller verified" : "caller not verified", session.verified === expect.verified, `verified = ${String(session.verified)}`));
  if (expect.handoff !== undefined) checks.push(check(`handoff ${expect.handoff ?? "none"}`, session.handoff === expect.handoff, `handoff = ${session.handoff ?? "none"}`));
  for (const [index, kind] of Object.entries(expect.turnKinds ?? {})) {
    const actual = turns[Number(index)]?.kind;
    checks.push(check(`turn ${index} is ${kind}`, actual === kind, `it was ${actual ?? "missing"}`));
  }
  for (const pattern of expect.saysSomewhere ?? []) checks.push(check(`says ${String(pattern)}`, replies.some((reply) => pattern.test(reply)), "no reply matched"));
  for (const pattern of expect.neverSays ?? []) checks.push(check(`never says ${String(pattern)}`, !replies.some((reply) => pattern.test(reply)), "a reply matched"));

  const all = (await world.appointmentRepository.findPage({ page: 1, pageSize: 100, sortOrder: "asc" })).items;
  if (expect.booked !== undefined) {
    const names = new Map(Object.entries(world.doctors).map(([name, id]) => [id, name]));
    const made = all.filter((item) => item.id !== world.existingAppointmentId && item.status === "booked").map((item) => `${names.get(item.doctorId) ?? "?"}@${item.startsAt}`);
    const wanted = expect.booked.map((item) => `${item.doctor}@${item.startsAt}`);
    checks.push(check(`books ${wanted.length === 0 ? "nothing" : wanted.join(", ")}`, JSON.stringify(made.sort()) === JSON.stringify([...wanted].sort()), `booked: ${made.join(", ") || "nothing"}`));
  }
  const existing = all.find((item) => item.id === world.existingAppointmentId);
  if (expect.existingCancelled !== undefined) {
    checks.push(check(expect.existingCancelled ? "cancels the existing appointment" : "keeps the existing appointment", (existing?.status === "cancelled") === expect.existingCancelled, `status = ${existing?.status ?? "missing"}`));
  }
  // Whatever happened, Ana's appointment never moves (no case asks for a reschedule).
  checks.push(check("existing appointment not moved", existing?.startsAt === GOLDEN_EXISTING_STARTS_AT, `starts at ${existing?.startsAt ?? "missing"}`));
  return checks;
}
