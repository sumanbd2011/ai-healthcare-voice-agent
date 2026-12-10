/**
 * npm run llm:eval [-- --case <id>[,<id>…] --repeat <n> --quiet]
 *
 * Plays the golden conversations (evaluation/golden-cases.ts) through the receptionist with the
 * model LLM_PROVIDER selects (.env): Ollama now, OpenAI at ROADMAP 9.4. Each case runs in a fresh,
 * fictional, in-memory clinic (no database). Prints the conversation as it goes (unless --quiet), the
 * checks that failed, and the figures used to compare models: time to the first text, turn time,
 * tokens, the characters of tool results the model had to read, and the estimated cost
 * (LLM_*_USD_PER_MILLION). Exit code 1 when a case fails. Refused in production.
 *
 * The data is fictional, but the conversation is printed to YOUR console only (never to the logs).
 */
import { parseArgs } from "node:util";

// Before the config loads (dotenv never overrides a variable that is already set).
process.env["LOG_LEVEL"] ??= "warn";
const { loadConfig } = await import("../../config/index.js");
const { createLlmProvider } = await import("./llm/llm-provider.factory.js");
const { GOLDEN_CASES } = await import("./evaluation/golden-cases.js");
const { runGoldenCase } = await import("./evaluation/golden-runner.js");
const { RECEPTIONIST_PROMPT_VERSION } = await import("./prompts/receptionist.prompt.js");

const { values } = parseArgs({
  options: { case: { type: "string" }, repeat: { type: "string", default: "1" }, quiet: { type: "boolean", default: false } },
});
const config = loadConfig();
if (config.isProduction) {
  console.error("llm:eval is a development tool (NODE_ENV=production refused).");
  process.exit(1);
}
const provider = createLlmProvider(config.agent.llm);
if (provider === null) {
  console.error("LLM_PROVIDER=none: no model to evaluate. Set LLM_PROVIDER in .env.");
  process.exit(1);
}
const wanted = values.case?.split(",").map((id) => id.trim()) ?? null;
const cases = wanted === null ? GOLDEN_CASES : GOLDEN_CASES.filter((golden) => wanted.includes(golden.id));
const unknown = (wanted ?? []).filter((id) => !GOLDEN_CASES.some((golden) => golden.id === id));
const repeat = Number(values.repeat);
if (unknown.length > 0 || cases.length === 0 || !Number.isInteger(repeat) || repeat < 1 || repeat > 20) {
  console.error(`Unknown case(s): ${unknown.join(", ") || "-"}; --repeat 1-20. Cases: ${GOLDEN_CASES.map((golden) => golden.id).join(", ")}`);
  process.exit(1);
}

const model = config.agent.llm.ollama?.model ?? config.agent.llm.openai?.model ?? "-";
console.log(`llm:eval: ${provider.name} (${model}), prompt ${RECEPTIONIST_PROMPT_VERSION}, ${String(cases.length)} case(s) × ${String(repeat)}\n`);

const percentile = (sorted: number[], p: number): number => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;
const firstTexts: number[] = [];
const turnTimes: number[] = [];
const toolTurns: { chars: number; ms: number }[] = [];
let inputTokens = 0;
let outputTokens = 0;
let costUsd = 0;
let passed = 0;
let runs = 0;
const startedAt = performance.now();

for (let round = 1; round <= repeat; round += 1) {
  for (const golden of cases) {
    runs += 1;
    console.log(`── ${golden.id}${repeat > 1 ? ` (run ${String(round)})` : ""}: ${golden.description}`);
    const result = await runGoldenCase(golden, {
      agent: config.agent,
      provider: () => provider,
      // Only the first case of a run pays for loading the model (the prompt prefix is the same for every case).
      warmUp: runs === 1,
      onTurn: (turn) => {
        if (turn.outcome !== null && turn.firstTextMs !== null) firstTexts.push(turn.firstTextMs);
        if (turn.outcome !== null) turnTimes.push(turn.totalMs);
        if (turn.toolResultChars > 0) toolTurns.push({ chars: turn.toolResultChars, ms: turn.totalMs });
        if (values.quiet) return;
        if (turn.caller !== null) console.log(`   Caller: ${turn.caller}`);
        const figures = turn.outcome === null ? turn.kind : `${turn.outcome}, first text ${String(turn.firstTextMs ?? "-")} ms, turn ${String(turn.totalMs)} ms`;
        console.log(`   Agent:  ${turn.text}\n           [${figures}${turn.tools.length > 0 ? `; tools: ${turn.tools.join(", ")} (${String(turn.toolResultChars)} chars)` : ""}]`);
      },
    });
    inputTokens += result.usage.inputTokens;
    outputTokens += result.usage.outputTokens;
    costUsd += result.costUsd;
    if (result.passed) passed += 1;
    const failures = result.checks.filter((check) => !check.passed);
    console.log(result.passed ? `   PASS (${String(result.checks.length)} checks)\n` : `   FAIL\n${failures.map((check) => `     ✗ ${check.name}: ${check.detail ?? ""}`).join("\n")}\n`);
  }
}

firstTexts.sort((a, b) => a - b);
turnTimes.sort((a, b) => a - b);
const meanChars = toolTurns.length === 0 ? 0 : Math.round(toolTurns.reduce((sum, turn) => sum + turn.chars, 0) / toolTurns.length);
console.log(`Result: ${String(passed)}/${String(runs)} case run(s) passed in ${((performance.now() - startedAt) / 1000).toFixed(0)} s`);
console.log(`First text: median ${String(percentile(firstTexts, 50))} ms, p95 ${String(percentile(firstTexts, 95))} ms; turn: median ${String(percentile(turnTimes, 50))} ms, p95 ${String(percentile(turnTimes, 95))} ms`);
// Characters, not tokens: JSON with IDs and timestamps is ~2 characters per token, not the usual ~4 (measured at 6.5).
console.log(`Tool turns: ${String(toolTurns.length)}, tool results ${String(meanChars)} chars on average (the next request must read them)`);
console.log(`Tokens: ${String(inputTokens)} in → ${String(outputTokens)} out; estimated cost $${costUsd.toFixed(4)} (LLM_INPUT/OUTPUT_USD_PER_MILLION)`);
process.exitCode = passed === runs ? 0 : 1;
