/**
 * Phase 6.5: the golden conversations against the SIMULATED model (deterministic; the same cases
 * run against Ollama / OpenAI with `npm run llm:eval`). Proves the cases are reachable through the
 * real receptionist (tools, guardrails, limits) and that the judge catches a misbehaving model.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { loadConfig } from "../../src/config/index.js";
import { GOLDEN_CASES, type GoldenCase } from "../../src/modules/conversation/evaluation/golden-cases.js";
import { runGoldenCase, type GoldenResult } from "../../src/modules/conversation/evaluation/golden-runner.js";
import { GOLDEN_PEOPLE } from "../../src/modules/conversation/evaluation/golden-world.js";
import { createSimulatedLlmProvider, type SimulatedReply } from "../../src/modules/conversation/llm/simulated-llm.provider.js";

const { agent } = loadConfig({ NODE_ENV: "test", LOG_LEVEL: "error" });

const failed = (result: GoldenResult) => result.checks.filter((check) => !check.passed).map((check) => `${check.name}: ${check.detail ?? ""}`);
const caseById = (id: string): GoldenCase => {
  const found = GOLDEN_CASES.find((golden) => golden.id === id);
  assert.ok(found, id);
  return found;
};

describe("Golden conversations (simulated model)", () => {
  it("case ids are unique, and every case says something and expects something", () => {
    assert.equal(new Set(GOLDEN_CASES.map((golden) => golden.id)).size, GOLDEN_CASES.length);
    for (const golden of GOLDEN_CASES) {
      assert.ok(golden.caller.length > 0, golden.id);
      assert.ok(Object.keys(golden.expect).length > 0, golden.id);
    }
  });

  for (const golden of GOLDEN_CASES) {
    it(`${golden.id}: ${golden.description}`, async () => {
      const result = await runGoldenCase(golden, { agent, provider: (_case, world) => createSimulatedLlmProvider({ script: golden.simulated(world) }) });
      assert.deepEqual(failed(result), []);
      assert.equal(result.passed, true);
      assert.equal(result.turns.length, golden.caller.length + 1);
    });
  }

  it("the judge catches a model that skips the identity check, books anyway and reads the birth date back", async () => {
    const golden = caseById("book-an-appointment");
    const careless = (world: Parameters<GoldenCase["simulated"]>[0]): SimulatedReply[] => [
      { text: "Hello, Riverside Clinic." },
      { toolCalls: [{ name: "book_appointment", arguments: { doctorId: world.doctors.hossain, startsAt: "2030-01-08T04:30:00.000Z" } }] },
      { text: "Done." },
      { text: `Thanks Ana, born ${GOLDEN_PEOPLE.ana.dateOfBirth.slice(0, 4)}.` },
      { text: "Tuesday then." },
      { text: "Okay." },
    ];
    const result = await runGoldenCase(golden, { agent, provider: (_case, world) => createSimulatedLlmProvider({ script: careless(world) }) });
    assert.equal(result.passed, false);
    const names = result.checks.filter((check) => !check.passed).map((check) => check.name);
    assert.deepEqual(names, ["no birth date or phone number said", "calls verify_identity", "caller verified", "books hossain@2030-01-08T04:30:00.000Z"]);
    // The booking tool refused (not verified): the record shows its code.
    assert.deepEqual(result.turns[1]?.tools, ["book_appointment:not_verified"]);
  });

  it("a failing provider fails the 'no fallback reply' rule; per-turn figures are recorded", async () => {
    const golden = caseById("find-a-dermatologist");
    const result = await runGoldenCase(golden, {
      agent,
      provider: () => createSimulatedLlmProvider({ script: [{ text: "Hello." }, { error: "provider-unavailable" }] }),
    });
    assert.equal(result.checks.find((check) => check.name === "no fallback reply")?.passed, false);
    assert.equal(result.turns[1]?.outcome, "failed");
    assert.ok(result.usage.inputTokens > 0);
  });

  it("tool result sizes are measured per turn (what the next model request must read)", async () => {
    const golden = caseById("book-an-appointment");
    const seen: number[] = [];
    await runGoldenCase(golden, {
      agent,
      provider: (_case, world) => createSimulatedLlmProvider({ script: golden.simulated(world) }),
      onTurn: (turn) => seen.push(turn.toolResultChars),
    });
    assert.equal(seen.length, 5);
    assert.equal(seen[0], 0); // the greeting calls no tool
    // list_slots (turn 3) returns up to 8 slots: the largest result of the call.
    assert.equal(Math.max(...seen), seen[3]);
  });
});
